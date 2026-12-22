import { createHash } from "node:crypto";
import { ErrorEnvelope } from "@opengeni/contracts";
import {
  ApplyOrgAgentRequest,
  type ApplyOrgAgentResponse,
  canonicalOrgAgentDefinitionJson,
  OrgAgentDefinition,
  type OrgAgentResponse,
  UpdateOrgAgentRequest,
} from "@opengeni/contracts/organization-agents";

/**
 * The organization agent routes the fake serves, written exactly as the API
 * registers them (`apps/api/src/routes/organization-agents.ts`, base
 * `/v1/organizations/:organizationId/agents`). A test checks each one is
 * still registered there with the permission an organization key needs, so a
 * CLI call to a route the API does not have, or a permission it does not
 * check, fails here as it would in production.
 */
export const ORG_AGENTS_BASE = "/v1/organizations/:organizationId/agents";
export const FAKE_API_ROUTES = [
  { method: "GET", suffix: "/by-key/:key", permission: "agents:read" },
  { method: "PUT", suffix: "/by-key/:key/apply", permission: "agents:manage" },
  { method: "GET", suffix: "/:agentId", permission: "agents:read" },
  { method: "PATCH", suffix: "/:agentId", permission: "agents:manage" },
] as const;

type Recorded = { method: string; url: string; headers: Record<string, string>; body: unknown };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const STATUS_CODES: Record<number, string> = {
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  422: "validation_failed",
};

/**
 * The API's error envelope (`ErrorEnvelope`), with the specific code in
 * `details.code` (or the whole `details`, as for a missing permission).
 */
export function apiError(
  status: number,
  details: string | Record<string, unknown> | null,
  message: string,
): Response {
  const envelope = ErrorEnvelope.parse({
    error: {
      status,
      code: STATUS_CODES[status] ?? "internal_error",
      message,
      retryable: false,
      requestId: "req_fake",
      ...(details ? { details: typeof details === "string" ? { code: details } : details } : {}),
    },
  });
  return Response.json(envelope, { status });
}

function match(pattern: string, pathname: string): Record<string, string> | null {
  const want = pattern.split("/");
  const have = pathname.split("/");
  if (want.length !== have.length) return null;
  const params: Record<string, string> = {};
  for (const [index, segment] of want.entries()) {
    const actual = have[index]!;
    if (segment.startsWith(":")) {
      if (!actual) return null;
      params[segment.slice(1)] = decodeURIComponent(actual);
    } else if (segment !== actual) return null;
  }
  return params;
}

type StoredAgent = {
  id: string;
  versions: { hash: string; definition: unknown }[];
  published: number | null;
  /** Row version (`rowVersion`, `expectedVersion`); every write bumps it. */
  rowVersion: number;
  /** Available in (`workspaceIds`). */
  workspaceIds: string[];
};

/**
 * An in-memory organization agents API with the real routes and error
 * envelope. `permissions` are the key's; when set, each route refuses a key
 * without its permission as the API does (403 `missing_permission`).
 * `workspaces` are the organization's team workspaces (PATCH refuses others
 * with 422 `workspace_not_found`, like the API). Before each of the next
 * `concurrentEdits` PATCHes, someone else adds a workspace in Console first,
 * so that PATCH fails with `agent_version_conflict`. `outOfScope` are
 * workspaces outside a workspace-limited key (PATCH naming one is refused with
 * a plain 403, as the API does). `archived`
 * agents aren't found by `GET by-key`, but a deploy finds them, as in the API.
 */
export function fakeApi(
  options: {
    managedInConsole?: string[];
    permissions?: readonly string[];
    workspaces?: readonly string[];
    concurrentEdits?: number;
    outOfScope?: readonly string[];
    archived?: readonly string[];
  } = {},
) {
  const requests: Recorded[] = [];
  const agents = new Map<string, StoredAgent>();
  let concurrentEdits = options.concurrentEdits ?? 0;
  const consoleEdits: string[] = [];

  const agentResponse = (key: string, record: StoredAgent): OrgAgentResponse => {
    const latest = record.versions.length;
    const versionOf = (number: number) => {
      const definition = OrgAgentDefinition.parse(record.versions[number - 1]!.definition);
      return {
        version: number,
        ...definition,
        toolCatalog: null,
        source: "deploy" as const,
        configHash: record.versions[number - 1]!.hash,
        createdBySubjectId: null,
        createdAt: "2026-11-19T10:00:00.000Z",
        publishedAt: record.published === number ? "2026-11-19T10:00:00.000Z" : null,
      };
    };
    return {
      agent: {
        id: record.id,
        key,
        name: "x",
        description: "",
        managedBy: "code",
        publishedVersion: record.published,
        latestVersion: latest,
        rowVersion: record.rowVersion,
        archivedAt: null,
        createdAt: "2026-11-19T10:00:00.000Z",
        updatedAt: "2026-11-19T10:00:00.000Z",
        published: record.published ? versionOf(record.published) : null,
        draft: record.published === latest ? null : versionOf(latest),
        workspaceIds: [...record.workspaceIds],
      },
    } as OrgAgentResponse;
  };

  const handlers: Record<
    (typeof FAKE_API_ROUTES)[number]["suffix"],
    (params: Record<string, string>, body: unknown) => Response
  > = {
    "/by-key/:key": (params) => {
      const record = agents.get(params.key!);
      if (!record || options.archived?.includes(params.key!))
        return apiError(404, "agent_not_found", "Agent not found.");
      return Response.json(agentResponse(params.key!, record));
    },
    "/by-key/:key/apply": (params, body) => {
      const key = params.key!;
      if (options.managedInConsole?.includes(key))
        return apiError(
          409,
          "agent_managed_in_console",
          "This agent is managed in Console; code deploys are refused.",
        );
      const parsed = ApplyOrgAgentRequest.safeParse(body);
      if (!parsed.success) return apiError(422, null, "Request validation failed.");
      const {
        publish,
        moveRunningChats: _move,
        dryRun,
        expectedVersion: _expected,
        ...definition
      } = parsed.data;
      const hash = `sha256:${createHash("sha256").update(canonicalOrgAgentDefinitionJson(definition)).digest("hex")}`;
      const existing = agents.get(key);
      const same = existing?.versions.findIndex((version) => version.hash === hash) ?? -1;
      const outcome = !existing ? "created" : same >= 0 ? "unchanged" : "updated";
      const version: number = same >= 0 ? same + 1 : (existing?.versions.length ?? 0) + 1;
      if (!dryRun) {
        const record = existing ?? {
          id: crypto.randomUUID(),
          versions: [],
          published: null,
          rowVersion: 1,
          workspaceIds: [],
        };
        if (same < 0) record.versions.push({ hash, definition });
        if (publish) record.published = version;
        if (existing && (same < 0 || publish)) record.rowVersion += 1;
        agents.set(key, record);
      }
      const response: ApplyOrgAgentResponse = {
        outcome,
        dryRun,
        configHash: hash,
        version,
        // Like the API: a dry run reports what a real deploy would publish.
        published: dryRun
          ? publish || existing?.published === version
          : agents.get(key)?.published === version,
        // Like the API: the agent after the deploy (as it is, for a dry run); none for a new one in a dry run.
        agent: agents.has(key) ? agentResponse(key, agents.get(key)!).agent : null,
        operation: null,
      };
      return Response.json(response, { status: outcome === "created" && !dryRun ? 201 : 200 });
    },
    // Like the API, an agent key here is not an id: 422 `validation_failed`.
    "/:agentId": (params) => {
      if (!UUID.test(params.agentId!)) return apiError(422, "validation_failed", "invalid agentId");
      const found = [...agents].find(([, record]) => record.id === params.agentId!.toLowerCase());
      if (!found) return apiError(404, "agent_not_found", "Agent not found.");
      return Response.json(agentResponse(found[0], found[1]));
    },
  };
  // PATCH shares the GET route's suffix, so it has its own handler.
  const patchAgent = (params: Record<string, string>, body: unknown): Response => {
    if (!UUID.test(params.agentId!)) return apiError(422, "validation_failed", "invalid agentId");
    const found = [...agents].find(([, record]) => record.id === params.agentId!.toLowerCase());
    if (!found) return apiError(404, "agent_not_found", "Agent not found.");
    const [key, record] = found;
    const parsed = UpdateOrgAgentRequest.safeParse(body);
    if (!parsed.success) return apiError(422, null, "Request validation failed.");
    if (parsed.data.workspaceIds?.some((id) => options.outOfScope?.includes(id.toLowerCase()))) {
      return apiError(403, null, "workspace is outside organization key scope");
    }
    if (concurrentEdits > 0) {
      // Someone adds a workspace in Console between the CLI's read and write.
      concurrentEdits -= 1;
      const edit = crypto.randomUUID();
      consoleEdits.push(edit);
      record.workspaceIds.push(edit);
      record.rowVersion += 1;
    }
    if (parsed.data.expectedVersion !== record.rowVersion) {
      return apiError(
        409,
        { code: "agent_version_conflict", currentVersion: record.rowVersion },
        "The agent was changed; reload it and try again.",
      );
    }
    if (parsed.data.workspaceIds !== undefined) {
      const known = new Set([...(options.workspaces ?? []), ...consoleEdits]);
      const ids = [...new Set(parsed.data.workspaceIds.map((id) => id.toLowerCase()))];
      const missing = ids.filter((id) => !known.has(id));
      if (missing.length > 0) {
        return apiError(
          422,
          { code: "workspace_not_found", missing },
          "An agent can be made available only in this organization's shared workspaces.",
        );
      }
      record.workspaceIds = ids;
    }
    record.rowVersion += 1;
    return Response.json(agentResponse(key, record));
  };

  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({
      method,
      url: input,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body,
    });
    for (const route of FAKE_API_ROUTES) {
      if (route.method !== method) continue;
      const params = match(`${ORG_AGENTS_BASE}${route.suffix}`, url.pathname);
      if (!params) continue;
      if (options.permissions && !options.permissions.includes(route.permission)) {
        return apiError(
          403,
          { code: "missing_permission", permission: route.permission },
          "You don't have permission to do that.",
        );
      }
      return route.method === "PATCH"
        ? patchAgent(params, body)
        : handlers[route.suffix](params, body);
    }
    return apiError(404, null, "Not found.");
  };
  return { fetch, requests, agents, consoleEdits };
}
