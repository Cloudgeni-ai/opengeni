import { isRecord, nonBlankString } from "@opengeni/contracts/values";
import { IntegrationProtocolError } from "../types";

export function googleDiscoveryToOpenApi(discovery: unknown): Record<string, unknown> {
  if (!isRecord(discovery)) {
    throw new IntegrationProtocolError(
      "google_discovery_shape",
      "Google Discovery document is invalid",
    );
  }
  const rootUrl = nonBlankString(discovery.rootUrl) ?? nonBlankString(discovery.baseUrl);
  const servicePath = nonBlankString(discovery.servicePath) ?? "";
  if (!rootUrl || !URL.canParse(rootUrl)) {
    throw new IntegrationProtocolError(
      "google_discovery_server",
      "Google Discovery document has no valid root URL",
    );
  }
  const paths: Record<string, unknown> = {};
  collectGoogleMethods(discovery, discovery.methods, paths);
  collectGoogleResources(discovery, discovery.resources, paths);
  if (Object.keys(paths).length === 0) {
    throw new IntegrationProtocolError(
      "google_discovery_empty",
      "Google Discovery document exposes no methods",
    );
  }
  const scopes =
    isRecord(discovery.auth) && isRecord(discovery.auth.oauth2)
      ? discovery.auth.oauth2.scopes
      : undefined;
  const scopeMap = isRecord(scopes)
    ? Object.fromEntries(
        Object.entries(scopes).map(([scope, value]) => [
          scope,
          isRecord(value) && typeof value.description === "string" ? value.description : "",
        ]),
      )
    : {};
  return {
    openapi: "3.1.0",
    info: {
      title: nonBlankString(discovery.title) ?? nonBlankString(discovery.name) ?? "Google API",
      description: nonBlankString(discovery.description) ?? "Google Discovery API",
      version: nonBlankString(discovery.version) ?? "v1",
    },
    servers: [{ url: new URL(servicePath, rootUrl).toString() }],
    paths,
    components: {
      schemas: Object.fromEntries(
        Object.entries(isRecord(discovery.schemas) ? discovery.schemas : {}).map(
          ([name, schema]) => [name, convertGoogleSchema(schema)],
        ),
      ),
      securitySchemes: {
        googleOAuth2: {
          type: "oauth2",
          flows: {
            authorizationCode: {
              authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
              tokenUrl: "https://oauth2.googleapis.com/token",
              scopes: scopeMap,
            },
          },
        },
      },
    },
    security: Object.keys(scopeMap).length > 0 ? [{ googleOAuth2: [] }] : [],
  };
}

function collectGoogleResources(
  document: Record<string, unknown>,
  value: unknown,
  paths: Record<string, unknown>,
): void {
  if (!isRecord(value)) return;
  for (const resource of Object.values(value)) {
    if (!isRecord(resource)) continue;
    collectGoogleMethods(document, resource.methods, paths);
    collectGoogleResources(document, resource.resources, paths);
  }
}

function collectGoogleMethods(
  document: Record<string, unknown>,
  value: unknown,
  paths: Record<string, unknown>,
): void {
  if (!isRecord(value)) return;
  for (const [fallbackId, rawMethod] of Object.entries(value)) {
    if (!isRecord(rawMethod)) continue;
    const path = nonBlankString(rawMethod.path);
    const httpMethod = nonBlankString(rawMethod.httpMethod)?.toLowerCase();
    if (!path || !httpMethod) continue;
    const parameters = Object.entries(isRecord(rawMethod.parameters) ? rawMethod.parameters : {})
      .sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([name, rawParameter]): Record<string, unknown>[] => {
        if (!isRecord(rawParameter)) return [];
        const location = rawParameter.location === "path" ? "path" : "query";
        return [
          {
            name,
            in: location,
            required: location === "path" || rawParameter.required === true,
            ...(nonBlankString(rawParameter.description)
              ? { description: nonBlankString(rawParameter.description) }
              : {}),
            schema: convertGoogleSchema(rawParameter),
          },
        ];
      });
    const requestRef = isRecord(rawMethod.request)
      ? nonBlankString(rawMethod.request.$ref)
      : undefined;
    const responseRef = isRecord(rawMethod.response)
      ? nonBlankString(rawMethod.response.$ref)
      : undefined;
    const operation: Record<string, unknown> = {
      operationId: nonBlankString(rawMethod.id) ?? fallbackId,
      // Discovery descriptions are often full documentation paragraphs. Keep
      // them as descriptions and use the stable method identity for the short
      // Opengeni tool display name.
      summary: nonBlankString(rawMethod.id) ?? fallbackId,
      description: nonBlankString(rawMethod.description),
      parameters,
      responses: {
        "200": {
          description: "Successful response",
          ...(responseRef
            ? {
                content: {
                  "application/json": {
                    schema: { $ref: `#/components/schemas/${escapeJsonPointer(responseRef)}` },
                  },
                },
              }
            : {}),
        },
      },
      ...(Array.isArray(rawMethod.scopes) && rawMethod.scopes.length > 0
        ? { security: [{ googleOAuth2: rawMethod.scopes }] }
        : {}),
    };
    if (requestRef) {
      operation.requestBody = {
        required: true,
        content: {
          "application/json": {
            schema: { $ref: `#/components/schemas/${escapeJsonPointer(requestRef)}` },
          },
        },
      };
    }
    const normalizedPath = path.startsWith("/") ? path : `/${path}`;
    const existing = isRecord(paths[normalizedPath]) ? paths[normalizedPath] : {};
    paths[normalizedPath] = { ...existing, [httpMethod]: operation };
  }
}

function convertGoogleSchema(value: unknown, depth = 0): Record<string, unknown> {
  if (!isRecord(value) || depth > 20) return {};
  if (typeof value.$ref === "string") {
    return { $ref: `#/components/schemas/${escapeJsonPointer(value.$ref)}` };
  }
  const result: Record<string, unknown> = {};
  const type = nonBlankString(value.type);
  if (type) result.type = type === "any" ? undefined : type;
  for (const key of [
    "description",
    "format",
    "pattern",
    "minimum",
    "maximum",
    "default",
  ] as const) {
    if (value[key] !== undefined) result[key] = value[key];
  }
  if (Array.isArray(value.enum)) result.enum = value.enum;
  if (isRecord(value.properties)) {
    result.type = result.type ?? "object";
    result.properties = Object.fromEntries(
      Object.entries(value.properties).map(([name, schema]) => [
        name,
        convertGoogleSchema(schema, depth + 1),
      ]),
    );
  }
  if (value.items !== undefined) {
    result.type = result.type ?? "array";
    result.items = convertGoogleSchema(value.items, depth + 1);
  }
  if (value.additionalProperties !== undefined) {
    result.additionalProperties =
      value.additionalProperties === true
        ? true
        : convertGoogleSchema(value.additionalProperties, depth + 1);
  }
  if (Array.isArray(value.required)) result.required = value.required;
  return Object.fromEntries(Object.entries(result).filter(([, entry]) => entry !== undefined));
}

function escapeJsonPointer(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}
