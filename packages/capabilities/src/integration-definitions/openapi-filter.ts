import { isRecord } from "@opengeni/contracts/values";
import { IntegrationProtocolError } from "../types";
import type { IntegrationDefinition } from "./types";

export function securityScopes(value: unknown): readonly (readonly string[])[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): string[][] => {
    if (!isRecord(entry)) return [];
    const scopes = Object.values(entry).flatMap((raw) =>
      Array.isArray(raw) ? raw.filter((scope): scope is string => typeof scope === "string") : [],
    );
    return scopes.length > 0 ? [[...new Set(scopes)].sort()] : [];
  });
}

export function filterOpenApiDocumentForDefinition(
  document: Record<string, unknown>,
  definition: IntegrationDefinition,
): Record<string, unknown> {
  if (
    definition.source.kind !== "openapi" ||
    (!definition.source.operationPathPrefixes?.length && !definition.source.operationAllowlist)
  ) {
    return document;
  }
  const operationPathPrefixes = definition.source.operationPathPrefixes;
  const operationAllowlist = definition.source.operationAllowlist;
  const excludedOperationPathPrefixes = definition.source.excludedOperationPathPrefixes ?? [];
  if (!isRecord(document.paths)) {
    throw new IntegrationProtocolError("openapi_paths", "OpenAPI document has no paths object");
  }
  const entries = Object.entries(document.paths)
    .filter(
      ([path]) =>
        (!operationPathPrefixes?.length ||
          operationPathPrefixes.some(
            (prefix) => path === prefix || path.startsWith(`${prefix}/`),
          )) &&
        !excludedOperationPathPrefixes.some(
          (prefix) => path === prefix || path.startsWith(`${prefix}/`),
        ),
    )
    .flatMap<[string, unknown]>(([path, item]) => {
      if (!operationAllowlist) return [[path, item]];
      if (!isRecord(item)) return [];
      const selected = operationAllowlist.filter((entry) => entry.path === path);
      const reviewedOperations = selected
        .filter(({ method }) => isRecord(item[method]))
        .map(
          ({
            method,
            operationId,
            summary,
            requiredScopes,
            odataSkipToken,
            description,
            requestPath,
            pathParameterDescriptions,
            omitQueryParameters,
          }) => {
            const operation = item[method] as Record<string, unknown>;
            if (operation.$ref)
              throw new IntegrationProtocolError(
                "integration_definition_reference",
                "Reviewed operations must be inline OpenAPI operations",
              );
            const { servers: _servers, ...reviewed } = operation;
            const reserved = reservedPathParameters(requestPath);
            const omitQuery = omitQueryParameters ?? [];
            // A request path naming other path parameters than the provider's
            // path gets its own parameter list, matching the request path.
            const reshaped = requestPath
              ? reshapedPathParameters(document, item.parameters, reviewed.parameters, {
                  template: requestPathTemplate(requestPath),
                  reserved,
                  descriptions: pathParameterDescriptions ?? {},
                })
              : undefined;
            const parameters = reviewedParameters(document, reshaped ?? reviewed.parameters, {
              reserved,
              omitQuery,
            });
            return {
              path: requestPath ? requestPathTemplate(requestPath) : path,
              reserved,
              omitQuery,
              ownParameters: reshaped !== undefined,
              method,
              operation: {
                ...reviewed,
                ...(operationId ? { operationId } : {}),
                ...(summary ? { summary } : {}),
                ...((parameters ?? reshaped) ? { parameters: parameters ?? reshaped } : {}),
                // Reviewed guidance is long; keep a short name when the provider has no summary.
                ...(description
                  ? {
                      description,
                      ...(summary || (typeof reviewed.summary === "string" && reviewed.summary)
                        ? {}
                        : { summary: `${method.toUpperCase()} ${path}` }),
                    }
                  : {}),
                ...(odataSkipToken
                  ? {
                      parameters: [
                        ...(parameters ??
                          reshaped ??
                          (Array.isArray(reviewed.parameters) ? reviewed.parameters : [])),
                        {
                          name: "$skiptoken",
                          in: "query",
                          required: false,
                          description:
                            "Opaque $skiptoken from the previous response @odata.nextLink, URL-decoded once. Keep the same resource and other query values. Never supply the full URL.",
                          schema: { type: "string", minLength: 1, maxLength: 16384 },
                        },
                      ],
                    }
                  : {}),
                ...(requiredScopes ? { security: [{ delegated: [...requiredScopes] }] } : {}),
              } as Record<string, unknown>,
            };
          },
        );
      if (reviewedOperations.length === 0) return [];
      // A shared query parameter an operation omits can only be removed by
      // moving the shared parameters into each operation.
      const sharedParameters = Array.isArray(item.parameters) ? item.parameters : [];
      const inlineShared = reviewedOperations.some(
        ({ omitQuery, ownParameters }) =>
          !ownParameters &&
          sharedParameters.some((parameter) => {
            const resolved = resolveParameter(document, parameter);
            return resolved?.in === "query" && omitQuery.includes(String(resolved.name));
          }),
      );
      // Preserve shared parameters and descriptions, but do not allow a path $ref
      // to reintroduce unreviewed methods or a provider override of the API origin.
      // An operation with a reviewed request path gets its own path item.
      const byPath = new Map<string, Record<string, unknown>>();
      const ownItems: [string, Record<string, unknown>][] = [];
      for (const reviewed of reviewedOperations) {
        if (reviewed.ownParameters) {
          // Its parameter list already includes the shared ones it keeps, so
          // it gets a path item of its own; a path it shares is merged below.
          ownItems.push([reviewed.path, { [reviewed.method]: reviewed.operation }]);
          continue;
        }
        const corrections = { reserved: reviewed.reserved, omitQuery: reviewed.omitQuery };
        let operation = reviewed.operation;
        if (inlineShared) {
          const merged = mergeParameters(document, sharedParameters, operation.parameters);
          operation = {
            ...operation,
            parameters: reviewedParameters(document, merged, corrections) ?? merged,
          };
        }
        const shared = inlineShared
          ? undefined
          : reviewedParameters(document, item.parameters, { ...corrections, omitQuery: [] });
        const pathItem = byPath.get(reviewed.path) ?? {
          ...(item.parameters && !inlineShared ? { parameters: shared ?? item.parameters } : {}),
          ...(item.summary ? { summary: item.summary } : {}),
          ...(item.description ? { description: item.description } : {}),
        };
        pathItem[reviewed.method] = operation;
        byPath.set(reviewed.path, pathItem);
      }
      return [...byPath, ...ownItems];
    });
  // A reviewed request path can name a path another operation already uses;
  // their methods are merged rather than one path item replacing the other.
  const paths: Record<string, unknown> = {};
  for (const [path, item] of entries) {
    const existing = paths[path];
    paths[path] =
      existing === undefined ? item : mergePathItems(document, definition, path, existing, item);
  }
  if (Object.keys(paths).length === 0) {
    throw new IntegrationProtocolError(
      "integration_definition_empty",
      `${definition.name} did not match any operations in the supplied OpenAPI document`,
    );
  }
  for (const [key, text] of Object.entries(definition.source.operationText ?? {})) {
    const [method, ...rest] = key.split(" ");
    const pathItem = paths[rest.join(" ")];
    const operation = isRecord(pathItem) && method ? pathItem[method] : undefined;
    if (!isRecord(pathItem) || !isRecord(operation) || operation.$ref) continue;
    paths[rest.join(" ")] = { ...pathItem, [method!]: { ...operation, ...text } };
  }
  return {
    ...document,
    paths,
    servers: [{ url: definition.baseUrl }],
  };
}

/** Path parameters a reviewed request path expands as paths (`{+name}`). */
function reservedPathParameters(requestPath: string | undefined): readonly string[] {
  return [...(requestPath ?? "").matchAll(/\{\+([^}]+)\}/g)].map((match) => match[1]!);
}

/**
 * The parameters of an operation sent on a reviewed request path, when that
 * path names other path parameters than the provider's: path parameters it
 * doesn't name are dropped and ones only it names are added as required
 * strings. Undefined when the path parameters already match, so existing
 * operations keep their bytes.
 */
function reshapedPathParameters(
  document: Record<string, unknown>,
  shared: unknown,
  own: unknown,
  input: {
    template: string;
    reserved: readonly string[];
    descriptions: Readonly<Record<string, string>>;
  },
): unknown[] | undefined {
  const names = [...input.template.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!);
  const merged = mergeParameters(document, shared, own);
  const pathNames = merged.flatMap((parameter) => {
    const resolved = resolveParameter(document, parameter);
    return resolved?.in === "path" ? [String(resolved.name)] : [];
  });
  if (
    pathNames.every((name) => names.includes(name)) &&
    names.every((name) => pathNames.includes(name))
  ) {
    return undefined;
  }
  const kept = merged.filter((parameter) => {
    const resolved = resolveParameter(document, parameter);
    return resolved?.in !== "path" || names.includes(String(resolved.name));
  });
  const added = names
    .filter((name) => !pathNames.includes(name))
    .map((name) => ({
      name,
      in: "path",
      required: true,
      ...(input.reserved.includes(name) ? { allowReserved: true } : {}),
      description:
        input.descriptions[name] ??
        (input.reserved.includes(name) ? RESERVED_PATH_PARAMETER_DESCRIPTION : name),
      schema: { type: "string" },
    }));
  return [...kept, ...added];
}

/** A reviewed request path as an OpenAPI path template (`{+name}` is `{name}`). */
export function requestPathTemplate(requestPath: string): string {
  return requestPath.replace(/\{\+([^}]+)\}/g, "{$1}");
}

const OPENAPI_METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

/** A parameter object, following local references (`#/...`). */
function resolveParameter(
  document: Record<string, unknown>,
  parameter: unknown,
): Record<string, unknown> | undefined {
  let current = parameter;
  for (let depth = 0; depth < 8; depth++) {
    if (!isRecord(current)) return undefined;
    const ref = current.$ref;
    if (typeof ref !== "string") return current;
    if (!ref.startsWith("#/")) return undefined;
    current = ref
      .slice(2)
      .split("/")
      .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
      .reduce<unknown>((value, part) => (isRecord(value) ? value[part] : undefined), document);
  }
  return undefined;
}

/** Shared path-level parameters an operation does not override, then its own. */
function mergeParameters(
  document: Record<string, unknown>,
  shared: unknown,
  own: unknown,
): unknown[] {
  const ownList = Array.isArray(own) ? own : [];
  const key = (parameter: unknown) => {
    const resolved = resolveParameter(document, parameter);
    return resolved ? `${String(resolved.in)} ${String(resolved.name)}` : undefined;
  };
  const overridden = new Set(ownList.map(key).filter(Boolean));
  const sharedList = Array.isArray(shared) ? shared : [];
  return [...sharedList.filter((parameter) => !overridden.has(key(parameter))), ...ownList];
}

/** A path item whose shared parameters are moved into each operation. */
function withInlineParameters(
  document: Record<string, unknown>,
  item: Record<string, unknown>,
): Record<string, unknown> {
  if (!Array.isArray(item.parameters)) return item;
  const { parameters: shared, ...rest } = item;
  for (const method of OPENAPI_METHODS) {
    const operation = rest[method];
    if (isRecord(operation)) {
      rest[method] = {
        ...operation,
        parameters: mergeParameters(document, shared, operation.parameters),
      };
    }
  }
  return rest;
}

function mergePathItems(
  document: Record<string, unknown>,
  definition: IntegrationDefinition,
  path: string,
  first: unknown,
  second: unknown,
): Record<string, unknown> {
  if (!isRecord(first) || !isRecord(second)) {
    throw new IntegrationProtocolError(
      "integration_definition_path",
      `${definition.name} has an invalid path item for ${path}`,
    );
  }
  const merged = withInlineParameters(document, first);
  const other = withInlineParameters(document, second);
  for (const method of OPENAPI_METHODS) {
    if (other[method] === undefined) continue;
    if (merged[method] !== undefined) {
      throw new IntegrationProtocolError(
        "integration_definition_duplicate_operation",
        `${definition.name} defines ${method.toUpperCase()} ${path} twice`,
      );
    }
    merged[method] = other[method];
  }
  return merged;
}

/** Generic guidance for a path parameter expanded as a path. */
const RESERVED_PATH_PARAMETER_DESCRIPTION =
  "A /-separated path as plain text, without quotes; segments are encoded for you.";

/**
 * Parameters with reviewed corrections: reserved path parameters are marked
 * `allowReserved` with path guidance, and query parameters the provider
 * rejects are dropped. Undefined when nothing changes, so unchanged
 * operations keep their bytes.
 */
function reviewedParameters(
  document: Record<string, unknown>,
  value: unknown,
  corrections: { reserved: readonly string[]; omitQuery: readonly string[] },
): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (corrections.reserved.length === 0 && corrections.omitQuery.length === 0) return undefined;
  return value.flatMap((parameter) => {
    const resolved = resolveParameter(document, parameter);
    if (!resolved) return [parameter];
    if (resolved.in === "query" && corrections.omitQuery.includes(String(resolved.name))) return [];
    if (resolved.in === "path" && corrections.reserved.includes(String(resolved.name)))
      return [
        {
          ...resolved,
          allowReserved: true,
          // A parameter a reviewed request path added keeps its reviewed text.
          description:
            resolved.allowReserved === true && typeof resolved.description === "string"
              ? resolved.description
              : RESERVED_PATH_PARAMETER_DESCRIPTION,
        },
      ];
    return [parameter];
  });
}
