import type { Settings } from "@opengeni/config";
import {
  gitCredentialBindingIdForRepository,
  gitCredentialProviderForRepository,
  defaultRepositoryMountPath,
  GitHubRepositoryUnavailableError,
  mergeResourceRefs as mergeContractResourceRefs,
  mergeToolRefEager,
  mergeToolRefs,
  normalizeRepositorySubpath,
  normalizeRepositoryTransportUri,
  normalizeResourceMountPath,
  resourceIdentityKey,
  resourceMountPath,
  resourceMountPathCollisionKey,
  ResourceRefConflictError,
  ResourceMountPathError,
  type RepositoryResourceRef,
  type ResourceRef,
  type ScheduledTaskToolPolicy,
  type ToolRef,
  type WorkspaceSessionToolDefaults,
} from "@opengeni/contracts";
import {
  listAllowedGitHubRepositoryIdsForWorkspace,
  requireFileForSubject,
  withSessionRlsActorContext,
  type SessionRlsActorContext,
  type Database,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { stableJson } from "@opengeni/contracts/values";

export function validateToolRefs(tools: ToolRef[], settings: McpSettings): ToolRef[] {
  const mcpServerIds = new Set(settings.mcpServers.map((server) => server.id));
  const out: ToolRef[] = [];
  for (const tool of tools) {
    if (tool.kind !== "mcp") {
      throw new HTTPException(422, {
        message: `unsupported tool kind: ${(tool as { kind?: string }).kind}`,
      });
    }
    const optional = tool.optional === true;
    if (!mcpServerIds.has(tool.id)) {
      if (optional) {
        continue;
      }
      throw new HTTPException(422, { message: `unknown MCP server id: ${tool.id}` });
    }

    //  - bare / optional:false is STRICT: the id must be configured here and
    //    runtime connection failure fails closed when preparation is demanded.
    //    Only an independent eager:true marker makes that a startup barrier.
    //  - optional:true + known id is preserved: runtime treats it like an
    //    auto-attached capability MCP and skips connect/list failures.
    //  - optional:true + unknown id is skipped above: the client explicitly
    //    opted into graceful degradation for MCPs (for example docs servers
    //    like context7) that only some deployments configure.
    out.push({
      kind: "mcp",
      id: tool.id,
      ...(optional ? { optional: true } : {}),
      ...(tool.eager === true
        ? { eager: true }
        : Array.isArray(tool.eager) && tool.eager.length > 0
          ? { eager: [...new Set(tool.eager)] }
          : {}),
      ...(tool.allowedTools !== undefined ? { allowedTools: [...new Set(tool.allowedTools)] } : {}),
    });
  }
  return mergeToolRefs([], out);
}

type McpSettings = Pick<Settings, "mcpServers">;

export function enabledCapabilityMcpToolRefs(
  settings: McpSettings,
  runtimeSettings: McpSettings,
): ToolRef[] {
  const configuredIds = new Set(settings.mcpServers.map((server) => server.id));
  return (
    runtimeSettings.mcpServers
      .filter((server) => !configuredIds.has(server.id))
      // AUTO-ATTACHED (workspace-default) capability servers are marked optional:
      // one of them having a broken/expired credential must SKIP that server, not
      // fail the whole turn before the model runs. The caller only reaches here
      // when the request omitted `tools`; an explicit list is never defaulted.
      .map((server) => ({ kind: "mcp", id: server.id, optional: true }))
  );
}

export function withDefaultEnabledCapabilityMcpTools(
  tools: ToolRef[],
  settings: McpSettings,
  runtimeSettings: McpSettings,
): ToolRef[] {
  return mergeToolRefs(tools, enabledCapabilityMcpToolRefs(settings, runtimeSettings));
}

/**
 * Apply the workspace's exact new-session MCP defaults when configured.
 * Stale or currently unavailable ids are optional and disappear from the
 * executable selection without making every new session fail during a rolling
 * connector change. An absent workspace override preserves the legacy
 * deployment + enabled-capability default.
 */
export function withWorkspaceDefaultMcpTools(
  tools: ToolRef[],
  settings: McpSettings,
  runtimeSettings: McpSettings,
  defaults: WorkspaceSessionToolDefaults | null,
): ToolRef[] {
  if (!defaults?.mcpServerIds) {
    return withDefaultEnabledCapabilityMcpTools(tools, settings, runtimeSettings);
  }
  return mergeToolRefs(
    tools,
    validateToolRefs(
      [
        ...defaults.mcpServerIds,
        ...(defaults.inheritConnectedMcpServers
          ? runtimeSettings.mcpServers
              .filter((server) => !["opengeni", "files", "docs"].includes(server.id))
              .map((server) => server.id)
          : []),
      ].map((id) => ({ kind: "mcp" as const, id, optional: true as const })),
      runtimeSettings,
    ),
  );
}

/**
 * The tools a run of a schedule that starts its own session gets now. A
 * schedule that follows the workspace defaults gets the defaults as they are
 * at this moment (never a copy saved earlier), minus the connectors a person
 * turned off, plus its own tools. Without a policy it gets exactly its tools.
 * The Opengeni carrier is never excluded.
 */
export function scheduledTaskRunTools(input: {
  agentConfig: { tools: ToolRef[]; toolPolicy?: ScheduledTaskToolPolicy | undefined };
  settings: McpSettings;
  runtimeSettings: McpSettings;
  workspaceDefaults: WorkspaceSessionToolDefaults | null;
}): ToolRef[] {
  const policy = input.agentConfig.toolPolicy;
  if (!policy) return [...input.agentConfig.tools];
  const excluded = new Set(policy.excludedMcpServerIds);
  const kept = (tool: ToolRef) =>
    tool.kind !== "mcp" || tool.id === "opengeni" || !excluded.has(tool.id);
  return withWorkspaceDefaultMcpTools(
    input.agentConfig.tools.filter(kept),
    input.settings,
    input.runtimeSettings,
    input.workspaceDefaults,
  ).filter(kept);
}

/** Drop stored refs that are no longer present in the current runtime registry. */
export function availableToolRefs(tools: ToolRef[], settings: McpSettings): ToolRef[] {
  const available = new Set(settings.mcpServers.map((server) => server.id));
  return tools.filter((tool) => available.has(tool.id));
}

/** A child or fixed-policy follow-up may narrow its allow-list, never widen it. */
export function assertToolRefsSubset(
  requested: ToolRef[],
  allowed: ToolRef[],
  message = "requested tools exceed the session tool policy",
): void {
  const allowedById = new Map(
    mergeToolRefs([], allowed).map((tool) => [`${tool.kind}:${tool.id}`, tool]),
  );
  const widened = requested.find((tool) => {
    const ceiling = allowedById.get(`${tool.kind}:${tool.id}`);
    return (
      !ceiling ||
      (ceiling.allowedTools !== undefined &&
        (tool.allowedTools === undefined ||
          tool.allowedTools.some((name) => !ceiling.allowedTools!.includes(name))))
    );
  });
  if (widened) {
    throw new HTTPException(403, { message: `${message}: ${widened.id}` });
  }
}

/** Validate runtime availability and then enforce the durable policy fence. */
export function validateToolRefsForSessionPolicy(input: {
  requested: ToolRef[];
  settings: McpSettings;
  allowedTools: ToolRef[];
  message: string;
}): ToolRef[] {
  const validated = validateToolRefs(input.requested, input.settings);
  assertToolRefsSubset(validated, input.allowedTools, input.message);
  return validated;
}

export function normalizeResources(resources: ResourceRef[]): ResourceRef[] {
  const mountPaths = new Map<string, string>();
  const identities = new Map<string, string>();
  const credentialBindingProviders = new Map<string, string>();
  const seenResources = new Set<string>();
  const out: ResourceRef[] = [];
  for (const resource of resources) {
    let normalized: ResourceRef;
    if (resource.kind === "file") {
      const mountPath = normalizeMountPath(resourceMountPath(resource));
      normalized = {
        kind: "file",
        fileId: resource.fileId,
        mountPath,
      };
    } else {
      const credentialProvider = gitCredentialProviderForRepository(resource);
      let normalizedUri: string;
      try {
        normalizedUri = normalizeRepositoryTransportUri(resource.uri);
      } catch (error) {
        throw new HTTPException(422, {
          message: error instanceof Error ? error.message : "invalid repository URI",
        });
      }
      const mountPath = normalizeMountPath(
        resource.mountPath ?? defaultRepositoryMountPath(normalizedUri, credentialProvider),
      );
      const credentialBindingId = gitCredentialBindingIdForRepository(resource, credentialProvider);
      if (
        (resource.credentialBindingId || resource.connectionId || resource.access) &&
        !credentialProvider
      ) {
        throw new HTTPException(422, {
          message: "repository credential bindings and access intent require a Git provider",
        });
      }
      if (credentialProvider && credentialBindingId) {
        const boundProvider = credentialBindingProviders.get(credentialBindingId);
        if (boundProvider && boundProvider !== credentialProvider) {
          throw new HTTPException(422, {
            message: `credential binding ${credentialBindingId} is assigned to multiple Git providers`,
          });
        }
        credentialBindingProviders.set(credentialBindingId, credentialProvider);
      }
      normalized = {
        kind: "repository",
        uri: normalizedUri,
        ref: resource.ref.trim(),
        mountPath,
        ...(resource.subpath ? { subpath: normalizeRepositorySubpath(resource.subpath) } : {}),
        ...(resource.provider ? { provider: resource.provider } : {}),
        ...(resource.connectionType ? { connectionType: resource.connectionType } : {}),
        ...(resource.credentialBindingId
          ? { credentialBindingId: resource.credentialBindingId }
          : {}),
        ...(resource.access ? { access: resource.access } : {}),
        ...(resource.repositoryId !== undefined ? { repositoryId: resource.repositoryId } : {}),
        ...(resource.installationId !== undefined
          ? { installationId: resource.installationId }
          : {}),
        ...(resource.projectId !== undefined ? { projectId: resource.projectId } : {}),
        ...(resource.connectionId ? { connectionId: resource.connectionId } : {}),
        ...(resource.githubInstallationId
          ? { githubInstallationId: resource.githubInstallationId }
          : {}),
        ...(resource.githubRepositoryId ? { githubRepositoryId: resource.githubRepositoryId } : {}),
        ...(resource.optional === true ? { optional: true } : {}),
      };
    }
    const key = stableJson(normalized);
    const mountCollisionKey = normalized.mountPath
      ? resourceMountPathCollisionKey(normalized.mountPath)
      : undefined;
    const mounted = mountCollisionKey ? mountPaths.get(mountCollisionKey) : undefined;
    if (mounted && mounted !== key) {
      throw new HTTPException(422, {
        message: `duplicate resource mount path: ${normalized.mountPath}`,
      });
    }
    if (normalized.mountPath) {
      mountPaths.set(mountCollisionKey!, key);
    }
    const identity = resourceIdentityKey(normalized);
    const seenIdentity = identities.get(identity);
    if (seenIdentity && seenIdentity !== key) {
      throw new HTTPException(422, {
        message: `duplicate resource with different settings: ${identity}`,
      });
    }
    identities.set(identity, key);
    if (!seenResources.has(key)) {
      seenResources.add(key);
      out.push(normalized);
    }
  }
  return out;
}

export function mergeResourceRefs(
  existing: ResourceRef[],
  additions: ResourceRef[],
): ResourceRef[] {
  try {
    return mergeContractResourceRefs(existing, additions, { rejectConflicts: true });
  } catch (error) {
    if (error instanceof ResourceRefConflictError) {
      throw new HTTPException(422, { message: error.message });
    }
    throw error;
  }
}

export function validateGitHubRepositorySelectionShapes(resources: ResourceRef[]): number[] {
  const selected = gitHubRepositorySelections(resources);
  if (selected.length === 0) {
    return [];
  }
  return [...new Set(selected.map((item) => item.installationId))];
}

export type PersonalGitHubRepositoryResource = RepositoryResourceRef & {
  provider: "github";
  connectionType: "github_personal";
  credentialBindingId: string;
  access: "read" | "write";
  repositoryId: string;
};

const PERSONAL_GITHUB_BINDING_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

function isPersonalGitHubRepositoryCandidate(
  resource: ResourceRef,
): resource is RepositoryResourceRef & { provider: "github"; credentialBindingId: string } {
  if (resource.kind !== "repository" || resource.connectionType !== "github_personal") {
    return false;
  }
  return resource.provider === "github" && resource.credentialBindingId !== undefined;
}

/**
 * Validate and return the dedicated personal-GitHub repository resource lane.
 * A host-opaque binding is only a selector for the server-side authority
 * snapshot; it never authorizes a repository on its own.
 */
export function personalGitHubRepositoryResources(
  resources: ResourceRef[],
): PersonalGitHubRepositoryResource[] {
  const selected: PersonalGitHubRepositoryResource[] = [];
  for (const resource of resources) {
    if (!isPersonalGitHubRepositoryCandidate(resource)) {
      if (resource.kind === "repository" && resource.connectionType === "github_personal") {
        throw new HTTPException(422, {
          message:
            'personal GitHub repository resources require the dedicated GitHub provider: provider "github", credentialBindingId, repositoryId and access from the person\'s Your GitHub repository list. A session or schedule an agent creates can name just uri, ref and connectionType when its turn holds Your GitHub access.',
        });
      }
      continue;
    }
    if (
      !PERSONAL_GITHUB_BINDING_ID_PATTERN.test(resource.credentialBindingId) ||
      typeof resource.repositoryId !== "string" ||
      !/^[1-9]\d*$/u.test(resource.repositoryId) ||
      (resource.access !== "read" && resource.access !== "write") ||
      resource.installationId !== undefined ||
      resource.githubInstallationId !== undefined ||
      resource.githubRepositoryId !== undefined ||
      resource.connectionId !== undefined ||
      resource.projectId !== undefined
    ) {
      throw new HTTPException(422, {
        message:
          "personal GitHub repository resources require one opaque binding, provider repository id, and explicit read or write access",
      });
    }
    let uri: URL;
    try {
      uri = new URL(resource.uri);
    } catch {
      throw new HTTPException(422, { message: "personal GitHub repository URI is invalid" });
    }
    if (
      uri.protocol !== "https:" ||
      uri.hostname !== "github.com" ||
      uri.port !== "" ||
      uri.username !== "" ||
      uri.password !== "" ||
      uri.search !== "" ||
      uri.hash !== "" ||
      uri.pathname.endsWith(".git") ||
      uri.pathname.split("/").filter(Boolean).length !== 2 ||
      resource.uri !== `${uri.origin}${uri.pathname.replace(/\/$/u, "")}`
    ) {
      throw new HTTPException(422, {
        message: "personal GitHub repository resources require a canonical GitHub HTTPS URI",
      });
    }
    selected.push(resource as PersonalGitHubRepositoryResource);
  }
  const identities = new Set<string>();
  for (const resource of selected) {
    const key = `${resource.credentialBindingId}\0${resource.repositoryId}`;
    if (identities.has(key)) {
      throw new HTTPException(422, {
        message: "personal GitHub repository resources must not contain duplicates",
      });
    }
    identities.add(key);
  }
  return selected;
}

/** @deprecated Use validateGitHubRepositorySelectionShapes for multi-installation sessions. */
export function validateGitHubRepositorySelectionShape(resources: ResourceRef[]): number | null {
  const installationIds = validateGitHubRepositorySelectionShapes(resources);
  if (installationIds.length > 1) {
    throw new HTTPException(422, {
      message: "GitHub App repository resources must belong to one installation",
    });
  }
  return installationIds[0] ?? null;
}

function gitHubRepositorySelections(
  resources: ResourceRef[],
): Array<{ installationId: number; repositoryId: number }> {
  return resources.flatMap((resource) => {
    if (resource.kind !== "repository") {
      return [];
    }
    if (isPersonalGitHubRepositoryCandidate(resource)) {
      return [];
    }
    const installationRaw =
      resource.githubInstallationId ??
      (resource.provider === "github" ? resource.installationId : undefined);
    const repositoryRaw =
      resource.githubRepositoryId ??
      (resource.provider === "github" ? resource.repositoryId : undefined);
    if (installationRaw === null && repositoryRaw === null) {
      return [];
    }
    if (installationRaw === undefined && repositoryRaw === undefined) {
      return [];
    }
    const installationId = positiveInteger(installationRaw);
    const repositoryId = positiveInteger(repositoryRaw);
    if (!installationId || !repositoryId) {
      throw new HTTPException(422, {
        message:
          "GitHub App repository resources require positive github_installation_id and github_repository_id",
      });
    }
    return [{ installationId, repositoryId }];
  });
}

export async function validateGitHubRepositorySelection(
  db: Database,
  workspaceId: string,
  resources: ResourceRef[],
): Promise<void> {
  personalGitHubRepositoryResources(resources);
  const installationIds = validateGitHubRepositorySelectionShapes(resources);
  if (installationIds.length === 0) {
    return;
  }
  const selections = gitHubRepositorySelections(resources);
  const unavailableRepositoryIds = new Set<string>();
  for (const installationId of installationIds) {
    const repositoryIds = selections
      .filter((selection) => selection.installationId === installationId)
      .map((selection) => selection.repositoryId);
    const allowed = new Set(
      await listAllowedGitHubRepositoryIdsForWorkspace(db, workspaceId, installationId, [
        ...new Set(repositoryIds),
      ]),
    );
    for (const repositoryId of repositoryIds) {
      if (!allowed.has(repositoryId)) {
        unavailableRepositoryIds.add(`${installationId}:${repositoryId}`);
      }
    }
  }
  if (unavailableRepositoryIds.size > 0) {
    // Name what lost access so the person can remove it or restore it; the
    // message keeps its historical text.
    const cause = new GitHubRepositoryUnavailableError(
      unavailableGitHubRepositoryNames(resources, unavailableRepositoryIds),
    );
    throw new HTTPException(422, { message: cause.message, cause });
  }
}

/** `owner/name` of each refused repository, in request order, without duplicates. */
function unavailableGitHubRepositoryNames(
  resources: ResourceRef[],
  unavailable: ReadonlySet<string>,
): string[] {
  const names = new Set<string>();
  for (const resource of resources) {
    const [selection] = gitHubRepositorySelections([resource]);
    if (!selection || !unavailable.has(`${selection.installationId}:${selection.repositoryId}`)) {
      continue;
    }
    names.add(githubRepositoryDisplayName(resource));
  }
  return [...names];
}

function githubRepositoryDisplayName(resource: ResourceRef): string {
  if (resource.kind !== "repository") return "";
  try {
    const path = new URL(resource.uri).pathname.replace(/\.git$/u, "");
    const [owner, name] = path.split("/").filter(Boolean);
    if (owner && name) return `${owner}/${name}`;
  } catch {
    // Not a URL: fall back to the stored identity below.
  }
  return resource.uri;
}

/**
 * An automatically attached (`optional: true`) GitHub App repository. A
 * session keeps these across turns; when one loses access the worker drops it
 * for the turn and reports it as skipped instead of failing the turn.
 */
export function isOptionalGitHubAppRepositoryResource(resource: ResourceRef): boolean {
  if (resource.kind !== "repository" || resource.optional !== true) return false;
  try {
    return gitHubRepositorySelections([resource]).length === 1;
  } catch {
    // A malformed selection is not exempt: the strict check refuses it.
    return false;
  }
}

/**
 * A 422 from repository selection validation is an authoritative stale or
 * revoked identity. Other failures (for example a database/catalog outage)
 * leave the result unknown and must not cause draft hydration to delete it.
 */
export function isAuthoritativeGitHubRepositorySelectionError(error: unknown): boolean {
  return error instanceof HTTPException && error.status === 422;
}

export async function validateFileResources(
  db: Database,
  accountId: string,
  workspaceId: string,
  subjectId: string | null,
  resources: ResourceRef[],
  privateFileContext?: SessionRlsActorContext,
): Promise<void> {
  return withSessionRlsActorContext(
    privateFileContext ?? {
      subjectId: subjectId ?? "service:file-resource-validation",
      privateFileOwnerSubjectId: null,
    },
    async () => {
      const fileIds = new Set<string>();
      for (const resource of resources) {
        if (resource.kind !== "file") {
          continue;
        }
        if (fileIds.has(resource.fileId)) {
          throw new HTTPException(422, { message: `duplicate file resource: ${resource.fileId}` });
        }
        fileIds.add(resource.fileId);
        const file = await requireFileForSubject(db, {
          accountId,
          workspaceId,
          subjectId: privateFileContext?.initiatingHumanSubjectId ?? subjectId,
          fileId: resource.fileId,
        }).catch(() => null);
        if (!file) {
          throw new HTTPException(422, { message: `unknown file resource: ${resource.fileId}` });
        }
        if (file.status !== "ready") {
          throw new HTTPException(422, {
            message: `file resource ${resource.fileId} is ${file.status}`,
          });
        }
      }
    },
  );
}

function normalizeMountPath(path: string): string {
  try {
    return normalizeResourceMountPath(path);
  } catch (error) {
    if (!(error instanceof ResourceMountPathError)) throw error;
    throw new HTTPException(422, { message: `invalid resource mount path: ${path}` });
  }
}

export function positiveInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0) {
    return Number(value);
  }
  return null;
}

export { mergeToolRefEager, mergeToolRefs, stableJson };
