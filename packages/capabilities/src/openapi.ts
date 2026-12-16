import type { CallToolResultContent, MCPCallToolOptions, MCPServer } from "@openai/agents";
import { ResponseBodyLimitError } from "@opengeni/network";
import { load as parseYaml } from "js-yaml";

import { applyCredentialPlacements } from "./auth";
import {
  DEFAULT_INTEGRATION_RESPONSE_BYTES,
  DEFAULT_INTEGRATION_TIMEOUT_MS,
  MAX_INTEGRATION_SPEC_BYTES,
  MAX_CURATED_INTEGRATION_SPEC_BYTES,
  MAX_INTEGRATION_TOOLS,
  fetchWithDeadline,
  readIntegrationResponse,
} from "./http";
import { canonicalJson, immutableRevisionId, sha256Hex, stableToolId } from "./revision";
import { DISPLAY_TITLE_META_KEY, displayTitleMeta } from "./operation-titles";
import type { GenericPathOperation } from "./integration-definitions";
import {
  GENERIC_PATH_OPERATION_KEYS,
  findGenericPathOperations,
  genericPathChangeMethod,
  genericPathHeaders,
  genericPathTools,
  resolveGenericPath,
  type GenericPathBinding,
} from "./openapi-generic-path";
import type {
  IntegrationCredentialResolver,
  IntegrationInvocationAuthority,
  IntegrationRevision,
  IntegrationToolDefinition,
  IntegrationTransport,
  JsonSchema,
} from "./types";
import { IntegrationInvocationError, IntegrationProtocolError } from "./types";
import { isRecord } from "@opengeni/contracts/values";

export type OpenApiHttpMethod =
  | "get"
  | "put"
  | "post"
  | "delete"
  | "patch"
  | "head"
  | "options"
  | "trace";

export interface OpenApiParameterBinding {
  readonly name: string;
  readonly location: "path" | "query" | "header" | "cookie";
  readonly required: boolean;
  readonly schema: JsonSchema;
  readonly description?: string;
  readonly style?: string;
  readonly explode?: boolean;
  /** A path parameter expanded as a path: `/` is kept and each segment encoded. */
  readonly allowReserved?: true;
}

export interface OpenApiOperationBinding {
  readonly method: OpenApiHttpMethod;
  readonly pathTemplate: string;
  readonly serverUrl: string;
  readonly parameters: readonly OpenApiParameterBinding[];
  readonly requestBody?: {
    readonly required: boolean;
    readonly contentTypes: readonly string[];
    readonly schemas: Readonly<Record<string, JsonSchema>>;
  };
  readonly requiredScopeAlternatives?: readonly (readonly string[])[];
  /**
   * Reviewed Microsoft Search entity types this operation may request. When
   * present, every request in the body must name only these entity types; any
   * other request is rejected before credentials are resolved.
   */
  readonly searchEntityTypes?: readonly string[];
  /** One of the generic tools for a definition's opted-in path scope. */
  readonly genericPath?: GenericPathBinding;
}

export type OpenApiRevision = IntegrationRevision<OpenApiOperationBinding, "openapi">;

export interface CompileOpenApiOptions {
  readonly definitionId: string;
  readonly sourceUrl?: string;
  readonly baseUrl?: string;
  readonly provider?: string;
  readonly schemaMode?: "provider_validated_json";
  /**
   * Reviewed `"<method> <path>"` operations that only read despite a non-GET
   * method (a POST search, for example), with any reviewed request-body rule.
   * Supplied by reviewed definitions only.
   */
  readonly readOnlyOperations?: ReadonlyMap<string, OpenApiReadOnlyOperationRule>;
  /**
   * Operations a reviewed definition opted in to reach through the generic
   * find and call tools. Supplied by reviewed definitions only.
   */
  readonly genericPathOperations?: readonly GenericPathOperation[];
}

export interface OpenApiReadOnlyOperationRule {
  /** Microsoft Search entity types the read may request; others are rejected. */
  readonly searchEntityTypes?: readonly string[];
}

export interface OpenApiServerOptions {
  readonly revision: OpenApiRevision;
  readonly transport: IntegrationTransport;
  readonly credentialResolver?: IntegrationCredentialResolver;
  readonly authority: IntegrationInvocationAuthority;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export type OpenApiAuthDiscovery =
  | { kind: "none" }
  | {
      kind: "oauth2";
      scopes: string[];
    }
  | {
      kind: "api_key";
      carrier: "header" | "query" | "cookie";
      name: string;
    }
  | { kind: "http"; scheme: string };

type LocalMcpTool = Awaited<ReturnType<MCPServer["listTools"]>>[number];

const methods = new Set<OpenApiHttpMethod>([
  "get",
  "put",
  "post",
  "delete",
  "patch",
  "head",
  "options",
  "trace",
]);
const forbiddenParameterHeaders = new Set([
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
]);

export function parseOpenApiDocument(
  source: string | Uint8Array,
  options: { maxBytes?: number } = {},
): Record<string, unknown> {
  const maxBytes = options.maxBytes ?? MAX_INTEGRATION_SPEC_BYTES;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > MAX_CURATED_INTEGRATION_SPEC_BYTES
  ) {
    throw new RangeError(
      `OpenAPI parser limit must be between 1 and ${MAX_CURATED_INTEGRATION_SPEC_BYTES} bytes`,
    );
  }
  const bytes = typeof source === "string" ? Buffer.byteLength(source) : source.byteLength;
  if (bytes === 0 || bytes > maxBytes) {
    throw new IntegrationProtocolError(
      "openapi_spec_size",
      `OpenAPI document must be between 1 and ${maxBytes} bytes`,
    );
  }
  const text =
    typeof source === "string" ? source : new TextDecoder("utf-8", { fatal: true }).decode(source);
  let parsed: unknown;
  try {
    parsed = parseYaml(text, { json: true });
  } catch {
    throw new IntegrationProtocolError(
      "openapi_parse",
      "OpenAPI document is not valid JSON or YAML",
    );
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.openapi !== "string" ||
    !/^3\.(?:0|1)(?:\.|$)/.test(parsed.openapi)
  ) {
    throw new IntegrationProtocolError(
      "openapi_version",
      "Only OpenAPI 3.0 and 3.1 documents are supported",
    );
  }
  if (!isRecord(parsed.paths)) {
    throw new IntegrationProtocolError("openapi_paths", "OpenAPI document has no paths object");
  }
  return parsed;
}

export function compileOpenApiRevision(
  source: string | Uint8Array | Record<string, unknown>,
  options: CompileOpenApiOptions,
): OpenApiRevision {
  const document = isRecord(source) ? source : parseOpenApiDocument(source);
  const info = isRecord(document.info) ? document.info : {};
  const documentServers = readServers(document.servers, options.baseUrl, options.sourceUrl);
  const documentSecurity = readSecurity(document.security);
  const tools: IntegrationToolDefinition[] = [];
  const bindings: Record<string, OpenApiOperationBinding> = {};
  const seen = new Map<string, number>();

  for (const [pathTemplate, rawPathItem] of Object.entries(
    document.paths as Record<string, unknown>,
  )) {
    const pathItem = resolveObject(document, rawPathItem, "path item");
    const sharedParameters = readParameters(document, pathItem.parameters);
    const pathServers = readServers(pathItem.servers, undefined, undefined);
    for (const [rawMethod, rawOperation] of Object.entries(pathItem)) {
      const method = rawMethod.toLowerCase() as OpenApiHttpMethod;
      if (!methods.has(method) || !isRecord(rawOperation)) continue;
      const operation = resolveObject(document, rawOperation, "operation");
      const operationKey = operationIdentity(method, pathTemplate, operation.operationId);
      const id = stableToolId(operationKey, seen);
      const parameters = mergeParameters(
        sharedParameters,
        readParameters(document, operation.parameters),
      );
      const requestBody = readRequestBody(document, operation.requestBody, options.schemaMode);
      const serverUrl = firstServerUrl(
        readServers(operation.servers, undefined, undefined),
        pathServers,
        documentServers,
      );
      const requiredScopeAlternatives =
        operation.security === undefined ? documentSecurity : readSecurity(operation.security);
      const readOnlyRule = options.readOnlyOperations?.get(`${method} ${pathTemplate}`);
      const safety = readOnlyRule ? "read" : classifyHttpSafety(method, operation);
      const inputSchema = operationInputSchema(parameters, requestBody);
      const outputSchema = options.schemaMode
        ? undefined
        : operationOutputSchema(document, operation.responses);
      const summary = stringValue(operation.summary) ?? stringValue(operation.description);
      tools.push({
        id,
        operationKey,
        name: summary ?? `${method.toUpperCase()} ${pathTemplate}`,
        description: toolDescription(method, pathTemplate, operation, safety),
        inputSchema,
        ...(outputSchema ? { outputSchema } : {}),
        safety,
        approvalMode: safety === "read" ? "never" : "ask",
        deprecated: operation.deprecated === true,
      });
      bindings[id] = {
        method,
        pathTemplate,
        serverUrl,
        parameters,
        ...(requestBody ? { requestBody } : {}),
        ...(requiredScopeAlternatives.length > 0 ? { requiredScopeAlternatives } : {}),
        ...(readOnlyRule?.searchEntityTypes
          ? { searchEntityTypes: [...readOnlyRule.searchEntityTypes] }
          : {}),
      };
      if (tools.length > MAX_INTEGRATION_TOOLS) {
        throw new IntegrationProtocolError(
          "openapi_tool_limit",
          `OpenAPI document exceeds the ${MAX_INTEGRATION_TOOLS}-tool limit`,
        );
      }
    }
  }
  if (tools.length === 0) {
    throw new IntegrationProtocolError("openapi_empty", "OpenAPI document exposes no operations");
  }
  const genericPathOperations = options.genericPathOperations ?? [];
  if (genericPathOperations.length > 0) {
    const serverUrl = Object.values(bindings)[0]!.serverUrl;
    const ids = {
      find: stableToolId(GENERIC_PATH_OPERATION_KEYS.find, seen),
      read: stableToolId(GENERIC_PATH_OPERATION_KEYS.read, seen),
      change: stableToolId(GENERIC_PATH_OPERATION_KEYS.change, seen),
    };
    tools.push(...genericPathTools(ids));
    bindings[ids.find] = {
      method: "get",
      pathTemplate: "/",
      serverUrl,
      parameters: [],
      genericPath: { role: "find", operations: genericPathOperations },
    };
    bindings[ids.read] = {
      method: "get",
      pathTemplate: "/",
      serverUrl,
      parameters: [],
      genericPath: { role: "read" },
    };
    bindings[ids.change] = {
      method: "post",
      pathTemplate: "/",
      serverUrl,
      parameters: [],
      genericPath: { role: "change" },
    };
  }
  // A document alone does not identify its executable revision: an explicit
  // base URL or relative-server resolution can change destinations without
  // changing any document bytes. Hash the normalized, effective operation
  // URLs and the primary URL used by the installation manifest, not raw
  // options (which may be equivalent or overridden).
  // Match the manifest's binding enumeration: integer-like tool IDs enumerate
  // numerically, independently of the tools' path traversal order.
  const contentSha256 = sha256Hex(
    canonicalJson({
      document,
      // Older compilers discarded serialization metadata. A refreshed catalog
      // must not collide with their immutable stored bindings for the same spec.
      ...(Object.values(bindings).some((binding) => binding.parameters.some(isNonExplodedFormQuery))
        ? { queryArraySerializationVersion: 1 }
        : {}),
      // Older compilers ignored allowReserved, so the same document compiled
      // to different bindings.
      ...(Object.values(bindings).some((binding) =>
        binding.parameters.some((parameter) => parameter.allowReserved),
      )
        ? { reservedPathExpansionVersion: 1 }
        : {}),
      ...(options.schemaMode ? { schemaMode: options.schemaMode } : {}),
      // The generic tools' scope is executable identity; absent, digests are unchanged.
      ...(genericPathOperations.length > 0 ? { genericPathOperations } : {}),
      // Reviewed read-only overrides change tool safety, so they are part of the
      // executable identity. Absent overrides keep existing digests unchanged.
      ...(options.readOnlyOperations && options.readOnlyOperations.size > 0
        ? {
            readOnlyOperations: Object.fromEntries(
              [...options.readOnlyOperations.entries()]
                .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
                .map(([key, rule]) => [
                  key,
                  rule.searchEntityTypes ? { searchEntityTypes: [...rule.searchEntityTypes] } : {},
                ]),
            ),
          }
        : {}),
      baseUrl: Object.values(bindings)[0]!.serverUrl,
      serverUrls: Object.fromEntries(
        Object.entries(bindings).map(([id, binding]) => [id, binding.serverUrl]),
      ),
    }),
  );
  return {
    id: immutableRevisionId("openapi", contentSha256),
    protocol: "openapi",
    definitionId: options.definitionId,
    contentSha256,
    source: {
      ...(options.sourceUrl ? { url: options.sourceUrl } : {}),
      ...(options.provider ? { provider: options.provider } : {}),
    },
    title: stringValue(info.title) ?? options.definitionId,
    ...(stringValue(info.description) ? { description: stringValue(info.description)! } : {}),
    ...(stringValue(info.version) ? { version: stringValue(info.version)! } : {}),
    tools,
    bindings,
  };
}

export function discoverOpenApiAuth(document: Record<string, unknown>): OpenApiAuthDiscovery {
  const components = isRecord(document.components) ? document.components : {};
  const schemes = isRecord(components.securitySchemes) ? components.securitySchemes : {};
  for (const raw of Object.values(schemes)) {
    const scheme = resolveObject(document, raw, "security scheme");
    if (scheme.type === "oauth2") {
      const flows = isRecord(scheme.flows) ? scheme.flows : {};
      const scopes = new Set<string>();
      for (const flow of Object.values(flows)) {
        if (!isRecord(flow) || !isRecord(flow.scopes)) continue;
        for (const scope of Object.keys(flow.scopes)) scopes.add(scope);
      }
      return { kind: "oauth2", scopes: [...scopes].sort() };
    }
    if (
      scheme.type === "apiKey" &&
      (scheme.in === "header" || scheme.in === "query" || scheme.in === "cookie") &&
      typeof scheme.name === "string" &&
      scheme.name.length > 0
    ) {
      return { kind: "api_key", carrier: scheme.in, name: scheme.name };
    }
    if (scheme.type === "http" && typeof scheme.scheme === "string") {
      return { kind: "http", scheme: scheme.scheme.toLowerCase() };
    }
  }
  return { kind: "none" };
}

export class OpenApiMcpServer implements MCPServer {
  readonly cacheToolsList = true;
  readonly useStructuredContent = true;
  readonly name: string;

  constructor(private readonly options: OpenApiServerOptions) {
    this.name = `openapi:${stableToolId(options.revision.definitionId)}`;
  }

  async connect(): Promise<void> {}
  async close(): Promise<void> {}
  async invalidateToolsCache(): Promise<void> {}

  async listTools(): Promise<LocalMcpTool[]> {
    return this.options.revision.tools.map(
      (tool) =>
        ({
          name: tool.id,
          description: tool.description,
          inputSchema: normalizeMcpSchema(tool.inputSchema),
          annotations: {
            readOnlyHint: tool.safety === "read",
            destructiveHint: tool.safety === "destructive",
            idempotentHint: isIdempotentMethod(this.options.revision.bindings[tool.id]?.method),
            openWorldHint: true,
          },
          _meta: {
            "opengeni/approvalMode": tool.approvalMode,
            "opengeni/operationKey": tool.operationKey,
            // The generic tools aren't provider operations; their own name is the title.
            ...(this.options.revision.bindings[tool.id]?.genericPath
              ? { [DISPLAY_TITLE_META_KEY]: tool.name }
              : displayTitleMeta(tool.operationKey, {
                  method: this.options.revision.bindings[tool.id]?.method,
                  serverUrl: this.options.revision.bindings[tool.id]?.serverUrl,
                })),
            "opengeni/revisionId": this.options.revision.id,
          },
        }) as LocalMcpTool,
    );
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> | null,
    _meta?: Record<string, unknown> | null,
    callOptions?: MCPCallToolOptions,
  ): Promise<CallToolResultContent> {
    const result = await invokeOpenApiOperation(
      this.options,
      toolName,
      args ?? {},
      callOptions?.signal,
    );
    const content = [
      {
        type: "text" as const,
        text: JSON.stringify(result),
      },
    ] as CallToolResultContent;
    content.structuredContent = result as Record<string, unknown>;
    content.isError = result.ok === false;
    return content;
  }
}

export function createOpenApiMcpServer(options: OpenApiServerOptions): MCPServer {
  return new OpenApiMcpServer(options);
}

export async function invokeOpenApiOperation(
  options: OpenApiServerOptions,
  toolId: string,
  toolArgs: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const toolBinding = options.revision.bindings[toolId];
  if (!toolBinding) {
    throw new IntegrationInvocationError(
      "operation_not_found",
      "Integration operation is not present in the frozen revision",
      "not_started",
      false,
    );
  }
  if (toolBinding.genericPath?.role === "find") {
    return {
      ok: true,
      status: 200,
      contentType: "application/json",
      data: findGenericPathOperations(
        toolBinding.genericPath.operations ?? [],
        toolArgs,
        reviewedToolsByOperation(options.revision),
      ),
    };
  }
  const { binding, args } = toolBinding.genericPath
    ? genericPathCall(options.revision, toolBinding, toolArgs)
    : { binding: toolBinding, args: toolArgs };
  assertSearchEntityTypes(binding, args);
  const searchRequests = separateSearchRequests(binding, args);
  if (searchRequests) {
    return invokeSearchRequestsInTurn(options, binding, toolId, args, searchRequests, signal);
  }
  return sendReviewedOperation(options, binding, toolId, args, signal);
}

/**
 * The entries of a reviewed search body that has more than one. Microsoft
 * Graph v1.0 refuses a body with several search requests ("Multiple entity
 * search is not supported in v1.0"), although each entry is valid alone.
 */
function separateSearchRequests(
  binding: OpenApiOperationBinding,
  args: Record<string, unknown>,
): readonly unknown[] | null {
  if (!binding.searchEntityTypes) return null;
  const body = args.body as { requests?: unknown } | undefined;
  const requests = body?.requests;
  return Array.isArray(requests) && requests.length > 1 ? requests : null;
}

/**
 * Run each search request of a multi-request body as its own call and answer
 * with their results in order, as one `value` list, the shape Graph returns
 * for a body it accepts. The first failure is returned as is.
 */
async function invokeSearchRequestsInTurn(
  options: OpenApiServerOptions,
  binding: OpenApiOperationBinding,
  toolId: string,
  args: Record<string, unknown>,
  requests: readonly unknown[],
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const value: unknown[] = [];
  let contentType: unknown;
  for (const request of requests) {
    const result = await sendReviewedOperation(
      options,
      binding,
      toolId,
      { ...args, body: { requests: [request] } },
      signal,
    );
    if (result.ok === false) return result;
    contentType ??= result.contentType;
    const data = result.data as { value?: unknown } | undefined;
    if (Array.isArray(data?.value)) value.push(...data.value);
    else if (data !== undefined) value.push(data);
  }
  return { ok: true, status: 200, contentType: contentType ?? "application/json", data: { value } };
}

async function sendReviewedOperation(
  options: OpenApiServerOptions,
  binding: OpenApiOperationBinding,
  toolId: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const firstCredential = await resolveOpenApiCredential(options, binding, toolId, args, false);
  let credential = firstCredential;
  // Redirect hops share the deadline of the request that answered with them.
  let startedAt = Date.now();
  let response = await sendOpenApiRequest(options, binding, args, firstCredential, signal);
  if (response.status === 401 && options.credentialResolver && options.authority.connectionRef) {
    const refreshed = await resolveOpenApiCredential(options, binding, toolId, args, true);
    if (isReplaySafeMethod(binding.method) && refreshed) {
      await response.body?.cancel().catch(() => undefined);
      credential = refreshed;
      startedAt = Date.now();
      response = await sendOpenApiRequest(options, binding, args, refreshed, signal);
    } else {
      await response.body?.cancel().catch(() => undefined);
      throw new IntegrationInvocationError(
        "authorization_rejected",
        "The connected account is no longer authorized for this operation",
        isReplaySafeMethod(binding.method) ? "failed" : "unknown",
        false,
        response.status,
      );
    }
  }
  const redirected = response.status >= 300 && response.status < 400;
  if (redirected) {
    response = await followCredentialFreeRedirects(
      options,
      binding,
      buildOperationUrl(binding, args),
      response,
      credential,
      startedAt,
      signal,
    );
  }
  let payload: Awaited<ReturnType<typeof readIntegrationResponse>>;
  try {
    payload = await readIntegrationResponse(
      response,
      options.maxResponseBytes ?? DEFAULT_INTEGRATION_RESPONSE_BYTES,
    );
  } catch (error) {
    if (!(error instanceof ResponseBodyLimitError)) throw error;
    throw new IntegrationInvocationError(
      "response_too_large",
      `The provider's response is larger than the ${error.maxBytes}-byte limit; ask for less, for example a smaller page or fewer fields`,
      binding.method === "get" || binding.method === "head" ? "failed" : "unknown",
      false,
      response.status,
    );
  }
  const result = {
    ok: response.ok,
    status: response.status,
    contentType: payload.contentType,
    data: payload.data,
  };
  // A redirect target (a pre-signed URL) answers for itself, not for the
  // connected account, so its refusal is the provider's result.
  if (!redirected && !response.ok && (response.status === 401 || response.status === 403)) {
    throw new IntegrationInvocationError(
      "authorization_rejected",
      "The connected account is no longer authorized for this operation",
      binding.method === "get" || binding.method === "head" ? "failed" : "unknown",
      false,
      response.status,
    );
  }
  if (credential) {
    const values = new Map<string, Set<string>>();
    for (const sent of new Set([credential, firstCredential])) {
      for (const placement of sent?.placements ?? []) {
        // OAuth resolvers can supply a preassembled Authorization header.
        const bearer =
          placement.carrier === "header" &&
          placement.name.toLowerCase() === "authorization" &&
          !placement.prefix
            ? /^(Bearer\s+)(\S+)$/iu.exec(placement.value)
            : null;
        const value = bearer?.[2] ?? placement.value;
        const prefix = bearer?.[1] ?? placement.prefix;
        const prefixes = values.get(value) ?? new Set<string>();
        if (prefix) prefixes.add(prefix);
        values.set(value, prefixes);
      }
    }
    hideCredentialEchoes(result, values);
  }
  return result;
}

// The decoded provider payload is fresh JSON, owned by this invocation. Walk
// iteratively so deeply nested responses keep their structure and field types.
function hideCredentialEchoes(result: Record<string, unknown>, values: Map<string, Set<string>>) {
  const literals = [...values.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
  const prefixes = literals.map((literal) => [...values.get(literal)!]);
  if (!literals.length) return;
  // Keep credential bytes out of compiled patterns (and pattern errors).
  // For short values require a complete word, not part of an identifier.
  const maskLiteral = (text: string) => {
    if (text.length < literals[literals.length - 1]!.length) return text;
    let output = "",
      cursor = 0;
    const positions = literals.map((value) => text.indexOf(value));
    for (;;) {
      let start = text.length,
        end = start;
      for (let i = 0; i < literals.length; i++) {
        const literal = literals[i]!;
        let at = positions[i]!;
        if (at === -1) continue;
        if (at < cursor) at = text.indexOf(literal, cursor);
        while (
          at !== -1 &&
          literal.length < 8 &&
          (/\w/u.test(text.charAt(at + literal.length)) ||
            (/\w/u.test(text.charAt(at - 1)) &&
              !prefixes[i]!.some((prefix) => text.endsWith(prefix, at))))
        )
          at = text.indexOf(literal, at + 1);
        positions[i] = at;
        if (at !== -1 && at < start) {
          start = at;
          end = at + literal.length;
        }
      }
      if (start === text.length) return cursor ? output + text.slice(cursor) : text;
      output += text.slice(cursor, start) + "[redacted secret: connection]";
      cursor = end;
    }
  };
  const mask = (text: string) => {
    if (!text.includes("{{") && !text.includes("[redacted")) return maskLiteral(text);
    let start = 0,
      output = "";
    for (const match of text.matchAll(
      /\{\{secret(?:file)?:[^{}\r\n]+\}\}|\[redacted(?: secret)?: [^\]\r\n]{1,200}\]/gu,
    )) {
      output += maskLiteral(text.slice(start, match.index)) + match[0];
      start = match.index + match[0].length;
    }
    return output + maskLiteral(text.slice(start));
  };
  // readIntegrationResponse creates objects for non-JSON binary downloads.
  // The bytes are an opaque transport encoding, not provider text.
  const type = result.contentType as string;
  const json = type === "application/json" || type.endsWith("+json");
  if (typeof result.data === "string") result.data = mask(result.data);
  if (!json || !result.data || typeof result.data !== "object") return;
  const pending = [result.data as Record<string, unknown>];
  while (pending.length) {
    const record = pending.pop()!;
    if (Array.isArray(record)) {
      for (let i = 0; i < record.length; i++) {
        const value: unknown = record[i];
        if (typeof value === "string") record[i] = mask(value);
        else if (value && typeof value === "object") pending.push(value as Record<string, unknown>);
      }
      continue;
    }
    let suffixes: Map<string, number> | undefined;
    for (const key of Object.keys(record)) {
      const value = record[key];
      if (typeof value === "string") record[key] = mask(value);
      else if (value && typeof value === "object") pending.push(value as Record<string, unknown>);
      const maskedKey = mask(key);
      if (maskedKey !== key) {
        // Keep altered keys within the gateway's 512-unit limit even when
        // the marker expands a short credential or a suffix is required.
        const base =
          maskedKey.length > 512 || (maskedKey.length > 492 && Object.hasOwn(record, maskedKey))
            ? "[redacted secret: connection]"
            : maskedKey;
        suffixes ??= new Map();
        let name = base,
          suffix = suffixes.get(base) ?? 1;
        while (Object.hasOwn(record, name)) name = `${base} ${++suffix}`;
        suffixes.set(base, suffix);
        record[name] = record[key];
        delete record[key];
      }
    }
  }
}

/**
 * A reviewed read-only search may only ask for its reviewed entity types, so a
 * connection's other granted scopes (mail, chats) cannot be searched without
 * the approval their own tools require.
 */
function assertSearchEntityTypes(
  binding: OpenApiOperationBinding,
  args: Record<string, unknown>,
): void {
  assertReviewedSearchEntityTypes(binding, args);
}

/** `"<method> <path template>"` of each reviewed tool, to point a find result at it. */
function reviewedToolsByOperation(revision: OpenApiRevision): ReadonlyMap<string, string> {
  return new Map(
    Object.entries(revision.bindings)
      .filter(([, binding]) => !binding.genericPath)
      .map(([id, binding]) => [`${binding.method} ${binding.pathTemplate}`, id]),
  );
}

/**
 * A generic call as an ordinary operation: the concrete path must match an
 * operation in the definition's scope, and its values are encoded into a
 * fixed path, so the request takes the same credential, redirect and
 * response handling as any reviewed tool.
 */
function genericPathCall(
  revision: OpenApiRevision,
  binding: OpenApiOperationBinding,
  args: Record<string, unknown>,
): { binding: OpenApiOperationBinding; args: Record<string, unknown> } {
  const operations =
    Object.values(revision.bindings).find((entry) => entry.genericPath?.role === "find")
      ?.genericPath?.operations ?? [];
  const method =
    binding.genericPath?.role === "change" ? genericPathChangeMethod(args.method) : "get";
  const resolved = resolveGenericPath(operations, method, args.path);
  const header = genericPathHeaders(args.header);
  const query = args.query;
  if (
    query !== undefined &&
    query !== null &&
    (typeof query !== "object" || Array.isArray(query))
  ) {
    throw new IntegrationInvocationError(
      "parameter_invalid",
      "query must be an object",
      "not_started",
      false,
    );
  }
  const contentType =
    typeof args.contentType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(args.contentType)
      ? args.contentType.toLowerCase()
      : "application/json";
  const hasBody = method !== "get" && args.body !== undefined;
  return {
    binding: {
      method,
      pathTemplate: resolved.path,
      serverUrl: binding.serverUrl,
      parameters: [],
      ...(hasBody
        ? { requestBody: { required: false, contentTypes: [contentType], schemas: {} } }
        : {}),
      ...(resolved.operation.scopes
        ? { requiredScopeAlternatives: resolved.operation.scopes }
        : {}),
    },
    args: {
      ...(query ? { query } : {}),
      header,
      ...(hasBody ? { body: args.body, contentType } : {}),
    },
  };
}

function assertReviewedSearchEntityTypes(
  binding: OpenApiOperationBinding,
  args: Record<string, unknown>,
): void {
  const allowed = binding.searchEntityTypes;
  if (!allowed) return;
  const reject = (detail: string): never => {
    throw new IntegrationInvocationError(
      "parameter_invalid",
      `${detail} Allowed entityTypes: ${allowed.join(", ")}.`,
      "not_started",
      false,
    );
  };
  const body = args.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return reject('Send the search as a JSON object body: {"requests":[...]}.');
  }
  // The provider may read property names case-insensitively, so a second
  // spelling must never smuggle in entity types the guard did not check.
  const unexpected = Object.keys(body).filter((key) => key !== "requests");
  if (unexpected.length > 0) {
    return reject(`The search body may only contain requests, not ${unexpected.join(", ")}.`);
  }
  const requests = (body as Record<string, unknown>).requests;
  if (!Array.isArray(requests) || requests.length === 0) {
    return reject("The search body needs a non-empty requests array.");
  }
  for (const request of requests) {
    if (typeof request !== "object" || request === null || Array.isArray(request)) {
      return reject("Every search request must be an object.");
    }
    if (
      Object.keys(request).some(
        (key) => key !== "entityTypes" && key.toLowerCase() === "entitytypes",
      )
    ) {
      return reject("Spell the search field exactly entityTypes.");
    }
    const entityTypes = (request as Record<string, unknown>).entityTypes;
    if (!Array.isArray(entityTypes) || entityTypes.length === 0) {
      return reject("Every search request needs a non-empty entityTypes array.");
    }
    for (const entityType of entityTypes) {
      if (
        typeof entityType !== "string" ||
        !allowed.some((entry) => entry.toLowerCase() === entityType.toLowerCase())
      ) {
        return reject(`This search cannot request entityType ${JSON.stringify(entityType)}.`);
      }
    }
  }
}

async function resolveOpenApiCredential(
  options: OpenApiServerOptions,
  binding: OpenApiOperationBinding,
  toolId: string,
  args: Record<string, unknown>,
  forceRefresh: boolean,
): Promise<Awaited<ReturnType<IntegrationCredentialResolver["resolve"]>>> {
  if (!options.credentialResolver || !options.authority.connectionRef) return null;
  const destinationUrl = buildOperationUrl(binding, args).toString();
  const credential = await options.credentialResolver.resolve({
    ...options.authority,
    protocol: "openapi",
    definitionId: options.revision.definitionId,
    revisionId: options.revision.id,
    operationKey: toolId,
    destinationUrl,
    ...(binding.requiredScopeAlternatives
      ? { requiredScopeAlternatives: binding.requiredScopeAlternatives }
      : {}),
    ...(forceRefresh ? { forceRefresh: true } : {}),
  });
  if (!credential && !forceRefresh) {
    throw new IntegrationInvocationError(
      "connection_required",
      "This integration needs a connected account",
      "not_started",
      false,
    );
  }
  return credential;
}

/** Redirect hops a safe read may follow, e.g. Graph `/content` to its download URL. */
export const MAX_INTEGRATION_REDIRECTS = 3;
const FOLLOWED_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Follow a safe read's redirects without its credentials. Providers commonly
 * answer a download with a redirect to a pre-signed URL (Microsoft Graph
 * `/content`, file exports, archives); the URL itself authorizes the read.
 * Each hop goes through the same pinned transport and deadline, carries no
 * Authorization or other credential header, cookie or credential query
 * parameter, and never downgrades from https. A mutation's redirect is still
 * rejected: its side effect may already have happened.
 */
async function followCredentialFreeRedirects(
  options: OpenApiServerOptions,
  binding: OpenApiOperationBinding,
  requestUrl: URL,
  first: Response,
  credential: Awaited<ReturnType<IntegrationCredentialResolver["resolve"]>>,
  startedAt: number,
  signal?: AbortSignal,
): Promise<Response> {
  const safe = binding.method === "get" || binding.method === "head";
  const credentialQueryNames = (credential?.placements ?? [])
    .filter((placement) => placement.carrier === "query")
    .map((placement) => placement.name);
  // The hops share the original request's deadline rather than each getting a new one.
  const deadline = startedAt + (options.timeoutMs ?? DEFAULT_INTEGRATION_TIMEOUT_MS);
  let response = first;
  let current = requestUrl;
  for (let hop = 0; response.status >= 300 && response.status < 400; hop++) {
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    const target = location && URL.canParse(location, current) ? new URL(location, current) : null;
    const reason = !safe
      ? "Integration attempted to redirect a credential-bearing request"
      : !FOLLOWED_REDIRECT_STATUSES.has(response.status)
        ? `Integration answered with HTTP ${response.status}, which is not a redirect it can follow`
        : !target
          ? "Integration answered with a redirect that has no usable Location"
          : hop >= MAX_INTEGRATION_REDIRECTS
            ? `Integration redirected more than ${MAX_INTEGRATION_REDIRECTS} times`
            : (current.protocol === "https:" && target.protocol !== "https:") ||
                target.username ||
                target.password
              ? "Integration redirected to an insecure destination"
              : undefined;
    if (reason || !target) {
      throw new IntegrationInvocationError(
        "redirect_rejected",
        reason ?? "Integration answered with a redirect that has no usable Location",
        safe ? "failed" : "unknown",
        false,
        response.status,
      );
    }
    target.hash = "";
    // Deleting re-serializes the whole query, which could break a signed
    // URL, so only a query that names a credential parameter is touched.
    for (const name of credentialQueryNames)
      if (target.searchParams.has(name)) target.searchParams.delete(name);
    try {
      response = await fetchWithDeadline(
        options.transport,
        target,
        {
          method: binding.method.toUpperCase(),
          headers: new Headers({ accept: "*/*" }),
          ...(signal ? { signal } : {}),
        },
        Math.max(1, deadline - Date.now()),
      );
    } catch (error) {
      if (!(error instanceof IntegrationInvocationError)) throw error;
      const timedOut = error.code === "request_timeout";
      throw new IntegrationInvocationError(
        timedOut ? "request_timeout" : "redirect_failed",
        timedOut
          ? "Integration request timed out while following its redirect"
          : "Following the integration's redirect failed; the destination may be unreachable or not allowed",
        error.outcome,
        // A destination the network policy refuses fails the same way again.
        timedOut && error.retryable,
        error.status,
      );
    }
    current = target;
  }
  return response;
}

async function sendOpenApiRequest(
  options: OpenApiServerOptions,
  binding: OpenApiOperationBinding,
  args: Record<string, unknown>,
  credential: Awaited<ReturnType<IntegrationCredentialResolver["resolve"]>>,
  signal?: AbortSignal,
): Promise<Response> {
  const url = buildOperationUrl(binding, args);
  const headers = buildOperationHeaders(binding, args);
  const body = buildOperationBody(binding, args, headers);
  if (credential) applyCredentialPlacements(url, headers, credential);
  if (credential?.authorizeProviderRequest) {
    let authorized = false;
    try {
      authorized = await credential.authorizeProviderRequest();
    } catch {
      authorized = false;
    }
    if (!authorized) {
      throw new IntegrationInvocationError(
        "authorization_rejected",
        "The connected account is no longer authorized for this operation",
        "not_started",
        false,
      );
    }
  }
  return await fetchWithDeadline(
    options.transport,
    url,
    {
      method: binding.method.toUpperCase(),
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(signal ? { signal } : {}),
    },
    options.timeoutMs ?? DEFAULT_INTEGRATION_TIMEOUT_MS,
  );
}

function readServers(
  value: unknown,
  explicitBaseUrl: string | undefined,
  sourceUrl: string | undefined,
): string[] {
  if (explicitBaseUrl) return [normalizeServerUrl(explicitBaseUrl)];
  const servers = Array.isArray(value)
    ? value.flatMap((entry): string[] =>
        isRecord(entry) && typeof entry.url === "string"
          ? [resolveServerUrl(entry.url, sourceUrl)]
          : [],
      )
    : [];
  if (servers.length > 0) return servers;
  if (sourceUrl && URL.canParse(sourceUrl)) {
    const source = new URL(sourceUrl);
    return [`${source.origin}/`];
  }
  return [];
}

function firstServerUrl(...groups: readonly string[][]): string {
  const server = groups.flat().find(Boolean);
  if (!server) {
    throw new IntegrationProtocolError(
      "openapi_server_missing",
      "OpenAPI operation has no resolvable server URL",
    );
  }
  return server;
}

function resolveServerUrl(value: string, sourceUrl?: string): string {
  if (/[{}]/.test(value)) {
    throw new IntegrationProtocolError(
      "openapi_server_variable",
      "OpenAPI server variables require an explicit resolved base URL",
    );
  }
  try {
    return normalizeServerUrl(sourceUrl ? new URL(value, sourceUrl).toString() : value);
  } catch {
    throw new IntegrationProtocolError("openapi_server_invalid", "OpenAPI server URL is invalid");
  }
}

function normalizeServerUrl(value: string): string {
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash) {
    throw new IntegrationProtocolError("openapi_server_invalid", "OpenAPI server URL is invalid");
  }
  return url.toString();
}

function readParameters(
  document: Record<string, unknown>,
  value: unknown,
): OpenApiParameterBinding[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): OpenApiParameterBinding[] => {
    const parameter = resolveObject(document, raw, "parameter");
    const location = parameter.in;
    if (
      typeof parameter.name !== "string" ||
      (location !== "path" &&
        location !== "query" &&
        location !== "header" &&
        location !== "cookie")
    ) {
      return [];
    }
    if (location === "header" && forbiddenParameterHeaders.has(parameter.name.toLowerCase()))
      return [];
    return [
      {
        name: parameter.name,
        location,
        required: location === "path" || parameter.required === true,
        // Retain the supported non-default encoding. Unchanged encodings keep
        // their old binding shape as well as their old immutable revision ID.
        ...(location === "query" &&
        (parameter.style ?? "form") === "form" &&
        parameter.explode === false
          ? { style: "form", explode: false }
          : {}),
        // Reserved expansion (OpenAPI allowReserved, RFC 6570 `{+name}`), as
        // reviewed definitions mark it. Other bindings keep their old shape
        // and immutable revision ID.
        ...(location === "path" && parameter.allowReserved === true
          ? { allowReserved: true as const }
          : {}),
        schema: dereferenceSchema(document, parameter.schema),
        ...(stringValue(parameter.description)
          ? { description: stringValue(parameter.description)! }
          : {}),
      },
    ];
  });
}

function mergeParameters(
  base: readonly OpenApiParameterBinding[],
  override: readonly OpenApiParameterBinding[],
): OpenApiParameterBinding[] {
  const merged = new Map(base.map((entry) => [`${entry.location}:${entry.name}`, entry]));
  for (const entry of override) merged.set(`${entry.location}:${entry.name}`, entry);
  return [...merged.values()];
}

function readRequestBody(
  document: Record<string, unknown>,
  value: unknown,
  schemaMode?: CompileOpenApiOptions["schemaMode"],
): OpenApiOperationBinding["requestBody"] | undefined {
  if (value === undefined) return undefined;
  const body = resolveObject(document, value, "request body");
  if (!isRecord(body.content)) return undefined;
  const schemas: Record<string, JsonSchema> = {};
  for (const [contentType, rawMedia] of Object.entries(body.content)) {
    if (!isRecord(rawMedia)) continue;
    const normalizedType = contentType.toLowerCase();
    const jsonBody = normalizedType === "application/json" || normalizedType.endsWith("+json");
    schemas[normalizedType] =
      schemaMode === "provider_validated_json" && jsonBody
        ? {
            description:
              "Request JSON for this API operation. The provider validates fields; follow the operation documentation.",
          }
        : dereferenceSchema(document, rawMedia.schema);
  }
  const contentTypes = Object.keys(schemas);
  return contentTypes.length === 0
    ? undefined
    : { required: body.required === true, contentTypes, schemas };
}

function operationInputSchema(
  parameters: readonly OpenApiParameterBinding[],
  body: OpenApiOperationBinding["requestBody"],
): JsonSchema {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const location of ["path", "query", "header", "cookie"] as const) {
    const group = parameters.filter((entry) => entry.location === location);
    if (group.length === 0) continue;
    properties[location] = {
      type: "object",
      properties: Object.fromEntries(
        group.map((entry) => [
          entry.name,
          { ...entry.schema, ...(entry.description ? { description: entry.description } : {}) },
        ]),
      ),
      required: group.filter((entry) => entry.required).map((entry) => entry.name),
      additionalProperties: false,
    };
    if (group.some((entry) => entry.required)) required.push(location);
  }
  if (body) {
    properties.body = body.schemas[body.contentTypes[0]!] ?? {};
    if (body.contentTypes.length > 1) {
      properties.contentType = { type: "string", enum: body.contentTypes };
    }
    if (body.required) required.push("body");
  }
  return { type: "object", properties, required, additionalProperties: false };
}

function operationOutputSchema(
  document: Record<string, unknown>,
  value: unknown,
): JsonSchema | undefined {
  if (!isRecord(value)) return undefined;
  for (const status of ["200", "201", "202", "203", "204", "default"]) {
    if (!(status in value)) continue;
    const response = resolveObject(document, value[status], "response");
    if (!isRecord(response.content)) return undefined;
    for (const media of Object.values(response.content)) {
      if (isRecord(media) && media.schema !== undefined) {
        return dereferenceSchema(document, media.schema);
      }
    }
  }
  return undefined;
}

function readSecurity(value: unknown): readonly (readonly string[])[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): string[][] => {
    if (!isRecord(entry)) return [];
    const scopes = Object.values(entry).flatMap((raw) =>
      Array.isArray(raw) ? raw.filter((scope): scope is string => typeof scope === "string") : [],
    );
    return scopes.length > 0 ? [[...new Set(scopes)].sort()] : [];
  });
}

function classifyHttpSafety(
  method: OpenApiHttpMethod,
  operation: Record<string, unknown>,
): IntegrationToolDefinition["safety"] {
  if (method === "get" || method === "head" || method === "options") return "read";
  const text =
    `${stringValue(operation.operationId) ?? ""} ${stringValue(operation.summary) ?? ""}`.toLowerCase();
  return method === "delete" || /\b(delete|destroy|remove|revoke|cancel|purge)\b/.test(text)
    ? "destructive"
    : "write";
}

function operationIdentity(method: OpenApiHttpMethod, path: string, operationId: unknown): string {
  return typeof operationId === "string" && operationId.trim()
    ? operationId.trim()
    : `${method}_${path}`;
}

function toolDescription(
  method: OpenApiHttpMethod,
  path: string,
  operation: Record<string, unknown>,
  safety: IntegrationToolDefinition["safety"],
): string {
  const description = stringValue(operation.description) ?? stringValue(operation.summary);
  const approval =
    safety === "read"
      ? "Read-only."
      : "Changes external state. Your tool permissions determine whether review is needed.";
  return `${description ? `${description.trim()} ` : ""}${method.toUpperCase()} ${path}. ${approval}`.trim();
}

function isIdempotentMethod(method: OpenApiHttpMethod | undefined): boolean {
  return (
    method === "get" ||
    method === "head" ||
    method === "options" ||
    method === "put" ||
    method === "delete"
  );
}

function isReplaySafeMethod(method: OpenApiHttpMethod): boolean {
  return method === "get" || method === "head" || method === "options";
}

/**
 * A path parameter's value as a path: each segment is encoded and `/` kept.
 * Leading, trailing and repeated slashes are dropped, so `/sites/hr` and
 * `sites/hr` mean the same. A segment that is already percent-encoded (a
 * path copied from a browser) is decoded once first, so `R%26D%20Team` and
 * `R&D Team` send the same bytes. A `.` or `..` segment, in either form,
 * would be resolved away by URL parsing, so it is refused instead of
 * silently reaching another path.
 */
function reservedPathValue(name: string, value: string): string {
  return value
    .split("/")
    .filter(Boolean)
    .map((segment) => pathSegment(name, decodedOnce(segment)))
    .join("/");
}

function decodedOnce(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** One encoded path segment; `.` and `..` would move the request elsewhere. */
function pathSegment(name: string, segment: string): string {
  const invalid = (reason: string) =>
    new IntegrationInvocationError(
      "parameter_invalid",
      `The path parameter ${JSON.stringify(name)} ${reason}`,
      "not_started",
      false,
    );
  if (segment === "." || segment === "..") throw invalid("cannot be or contain . or ..");
  try {
    return encodeURIComponent(segment);
  } catch {
    throw invalid("is not valid Unicode text");
  }
}

function buildOperationUrl(binding: OpenApiOperationBinding, args: Record<string, unknown>): URL {
  const pathArgs = objectValue(args.path);
  const path = binding.pathTemplate.replace(/\{([^}]+)\}/g, (_match, name: string) => {
    const value = pathArgs[name];
    if (value === undefined || value === null) {
      throw new IntegrationInvocationError(
        "path_parameter_missing",
        `The required path parameter ${JSON.stringify(name)} is missing`,
        "not_started",
        false,
      );
    }
    const parameter = binding.parameters.find(
      (entry) => entry.location === "path" && entry.name === name,
    );
    return parameter?.allowReserved
      ? reservedPathValue(name, scalarString(value))
      : pathSegment(name, scalarString(value));
  });
  const base = new URL(binding.serverUrl);
  // `./` keeps a first segment with a colon (`{drive-id}:/…`) from reading as a scheme.
  const url = new URL(
    `./${path.replace(/^\//, "")}`,
    base.toString().endsWith("/") ? base : new URL(`${base}/`),
  );
  const query = objectValue(args.query);
  for (const [name, value] of Object.entries(query)) {
    const parameter = binding.parameters.find(
      (entry) => entry.location === "query" && entry.name === name,
    );
    appendQueryValue(url, name, value, parameter);
  }
  return url;
}

function buildOperationHeaders(
  binding: OpenApiOperationBinding,
  args: Record<string, unknown>,
): Headers {
  const headers = new Headers({ accept: "application/json, text/plain;q=0.9, */*;q=0.5" });
  for (const [name, value] of Object.entries(objectValue(args.header))) {
    if (forbiddenParameterHeaders.has(name.toLowerCase())) continue;
    headers.set(name, scalarString(value));
  }
  const cookies = Object.entries(objectValue(args.cookie)).map(
    ([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(scalarString(value))}`,
  );
  if (cookies.length > 0) headers.set("cookie", cookies.join("; "));
  if (binding.requestBody && args.body !== undefined) {
    const requested =
      typeof args.contentType === "string" ? args.contentType.toLowerCase() : undefined;
    const contentType =
      requested && binding.requestBody.contentTypes.includes(requested)
        ? requested
        : binding.requestBody.contentTypes[0]!;
    headers.set("content-type", contentType);
  }
  return headers;
}

function buildOperationBody(
  binding: OpenApiOperationBinding,
  args: Record<string, unknown>,
  headers: Headers,
): BodyInit | undefined {
  if (!binding.requestBody || args.body === undefined) return undefined;
  const contentType = headers.get("content-type") ?? "application/json";
  if (contentType === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(objectValue(args.body)))
      appendSearchParam(params, key, value);
    return params;
  }
  if (contentType === "application/json" || contentType.endsWith("+json")) {
    return JSON.stringify(args.body);
  }
  if (typeof args.body === "string") return args.body;
  throw new IntegrationInvocationError(
    "request_body_unsupported",
    "This operation requires a text body for the selected content type",
    "not_started",
    false,
  );
}

function isNonExplodedFormQuery(parameter: OpenApiParameterBinding | undefined): boolean {
  return (
    parameter?.location === "query" &&
    (parameter.style ?? "form") === "form" &&
    parameter.explode === false
  );
}

function appendQueryValue(
  url: URL,
  name: string,
  value: unknown,
  parameter: OpenApiParameterBinding | undefined,
): void {
  if (Array.isArray(value)) {
    if (isNonExplodedFormQuery(parameter)) {
      url.searchParams.append(name, value.map(scalarString).join(","));
    } else {
      for (const entry of value) url.searchParams.append(name, scalarString(entry));
    }
  } else if (value !== undefined && value !== null) {
    url.searchParams.append(name, scalarString(value));
  }
}

function appendSearchParam(params: URLSearchParams, name: string, value: unknown): void {
  if (Array.isArray(value)) {
    for (const entry of value) params.append(name, scalarString(entry));
  } else if (value !== undefined && value !== null) {
    params.append(name, scalarString(value));
  }
}

function scalarString(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  throw new IntegrationInvocationError(
    "parameter_invalid",
    "Integration parameters must be strings, numbers, booleans, or arrays of them",
    "not_started",
    false,
  );
}

function objectValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function resolveObject(
  document: Record<string, unknown>,
  value: unknown,
  label: string,
): Record<string, unknown> {
  const resolved = resolveLocalRef(document, value);
  if (!isRecord(resolved)) {
    throw new IntegrationProtocolError("openapi_shape", `OpenAPI ${label} is invalid`);
  }
  return resolved;
}

function resolveLocalRef(document: Record<string, unknown>, value: unknown): unknown {
  if (!isRecord(value) || typeof value.$ref !== "string") return value;
  if (!value.$ref.startsWith("#/")) {
    throw new IntegrationProtocolError(
      "openapi_external_ref",
      "External OpenAPI references are not supported; bundle the document first",
    );
  }
  return value.$ref
    .slice(2)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>((current, part) => (isRecord(current) ? current[part] : undefined), document);
}

function dereferenceSchema(
  document: Record<string, unknown>,
  value: unknown,
  seen = new Set<string>(),
  depth = 0,
): JsonSchema {
  if (depth > 20) return {};
  if (isRecord(value) && typeof value.$ref === "string") {
    if (seen.has(value.$ref)) return {};
    const nextSeen = new Set(seen).add(value.$ref);
    return dereferenceSchema(document, resolveLocalRef(document, value), nextSeen, depth + 1);
  }
  if (!isRecord(value)) return {};
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "properties" && isRecord(entry)) {
      result.properties = Object.fromEntries(
        Object.entries(entry).map(([name, schema]) => [
          name,
          dereferenceSchema(document, schema, seen, depth + 1),
        ]),
      );
    } else if (key === "items") {
      result.items = dereferenceSchema(document, entry, seen, depth + 1);
    } else if (key === "allOf" || key === "anyOf" || key === "oneOf") {
      result[key] = Array.isArray(entry)
        ? entry.map((schema) => dereferenceSchema(document, schema, seen, depth + 1))
        : [];
    } else if (key !== "$ref") {
      result[key] = entry;
    }
  }
  return result;
}

function normalizeMcpSchema(schema: JsonSchema): LocalMcpTool["inputSchema"] {
  return {
    type: "object",
    properties: isRecord(schema.properties) ? schema.properties : {},
    required: Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
    additionalProperties: schema.additionalProperties === true,
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
