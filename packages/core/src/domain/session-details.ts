import type { Settings } from "@opengeni/config";
import {
  decodeContextParts,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type EstimatedContextPart,
  type ModelContextContributionSummary,
  type ModelContextUsageSummary,
  type Session,
  type SessionContextPartId,
  type SessionDetailsKnowledgeScope,
  type SessionDetailsResponse,
} from "@opengeni/contracts";
import {
  getLatestSessionModelCallContext,
  getSessionVisibility,
  requireWorkspace,
  type Database,
} from "@opengeni/db";
import { settingsWithEnabledCapabilityMcpServers } from "./capabilities/runtime-servers";
import {
  listConnectionsNeedingReconnect,
  mcpAccountsNeedingReconnect,
} from "./connections-needing-reconnect";
import { nangoBackendsFor } from "./nango-integrations";
import {
  resolveSessionToolPolicy,
  workspaceSessionToolPolicyDefaultServerIdsFor,
} from "./session-tool-policy";

type DetailsSession = Pick<
  Session,
  | "id"
  | "lastInputTokens"
  | "instructions"
  | "tools"
  | "toolPolicy"
  | "mcpServers"
  | "firstPartyMcpTools"
  | "firstPartyMcpPermissions"
  | "toolPolicyVersion"
> & { tenancy?: { visibility: "private" | "workspace" } | undefined };

/** First-party servers every chat has; they are not connectors the person manages. */
const BUILT_IN_MCP_SERVER_IDS = new Set(["opengeni", "files", "docs"]);

/**
 * Scale local estimates to the provider's count, exactly: every part by the
 * same ratio, with largest-remainder rounding so the sum is exact. Largest
 * first, zero parts omitted.
 */
export function scaleContextParts(
  parts: readonly EstimatedContextPart[],
  usedTokens: number,
): { id: SessionContextPartId; tokens: number }[] | null {
  if (!Number.isSafeInteger(usedTokens) || usedTokens <= 0 || parts.length === 0) return null;
  const known = parts.reduce((sum, part) => sum + part.estimatedTokens, 0);
  if (!(known > 0)) return null;
  const exact = parts.map((part) => (part.estimatedTokens * usedTokens) / known);
  const floors = exact.map(Math.floor);
  let remaining = usedTokens - floors.reduce((sum, value) => sum + value, 0);
  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - floors[index]! }))
    .sort((left, right) => right.remainder - left.remainder || left.index - right.index);
  for (const { index } of byRemainder) {
    if (remaining <= 0) break;
    floors[index]! += 1;
    remaining -= 1;
  }
  return parts
    .map((part, index) => ({ id: part.id, tokens: floors[index]! }))
    .filter((part) => part.tokens > 0)
    .sort((left, right) => right.tokens - left.tokens || left.id.localeCompare(right.id));
}

/**
 * The chat's context use. `usedTokens` is the chat's latest input tokens.
 * Window, threshold and breakdown come from the latest model call that
 * recorded a summary, only when that call is the one `usedTokens` counts (its
 * recorded provider count matches); otherwise they are unknown, since that
 * summary may describe another request or model.
 */
export function sessionDetailsContext(
  lastInputTokens: number | null,
  latest: { occurredAt: string; summary: ModelContextUsageSummary | null } | null,
): SessionDetailsResponse["context"] {
  if (lastInputTokens === null || !Number.isSafeInteger(lastInputTokens) || lastInputTokens <= 0)
    return null;
  const summary = latest?.summary ?? null;
  const paired = summary !== null && summary.inputTokens === lastInputTokens;
  const parts =
    paired && summary.parts
      ? scaleContextParts(decodeContextParts(summary.parts), lastInputTokens)
      : null;
  return {
    usedTokens: lastInputTokens,
    windowTokens: paired ? summary.windowTokens : null,
    compactAtTokens: paired ? summary.compactAtTokens : null,
    parts,
    capturedAt: parts && latest ? latest.occurredAt : null,
  };
}

/** A context whose summary has not landed yet (it is written just after the count). */
export function sessionDetailsContextUnpaired(details: SessionDetailsResponse): boolean {
  return (
    details.context !== null &&
    details.context.windowTokens === null &&
    details.context.compactAtTokens === null &&
    details.context.parts === null
  );
}

/**
 * The instruction layers the chat's latest model call applied: the workspace
 * instruction policy's layers (workspace, role and personal), or the legacy
 * workspace instructions, plus the chat's own instructions.
 */
export function sessionDetailsInstructions(
  contributions: readonly ModelContextContributionSummary[] | null,
  sessionInstructions: string | null,
): SessionDetailsResponse["instructions"] {
  if (contributions === null) return null;
  const policyLayers = contributions
    .filter(
      (contribution) =>
        contribution.source === "workspace_instruction_policy" ||
        contribution.source === "legacy_workspace_instructions",
    )
    .reduce((sum, contribution) => sum + contribution.items, 0);
  return { active: policyLayers + (sessionInstructions?.trim() ? 1 : 0) };
}

type DetailsToolRef = { id: string; allowedTools?: readonly string[] | undefined };
type DetailsServer = {
  id: string;
  name?: string | undefined;
  allowedTools?: readonly string[] | undefined;
  connectionRef?: { providerDomain: string } | undefined;
};

/**
 * Whether the chat's agent has Knowledge search, by the same rule that gives
 * a new chat its knowledge_search tool (`newSessionKnowledgeSearchTools`):
 * through the opengeni server when the chat selects it as a first-party tool
 * with the documents:search permission, or through the docs server when that
 * server offers it. Either server must be among the chat's resolved tools.
 */
export function sessionSearchesKnowledge(
  session: Pick<DetailsSession, "firstPartyMcpTools" | "firstPartyMcpPermissions">,
  toolRefs: readonly DetailsToolRef[],
  servers: ReadonlyMap<string, DetailsServer>,
): boolean {
  const canSearch = (ref: DetailsToolRef) =>
    ref.allowedTools === undefined || ref.allowedTools.includes("knowledge_search");
  const permissions = (session.firstPartyMcpPermissions ??
    DEFAULT_FIRST_PARTY_MCP_PERMISSIONS) as readonly string[];
  const viaOpengeni =
    session.firstPartyMcpTools.includes("knowledge_search") &&
    permissions.includes("documents:search") &&
    toolRefs.some((ref) => ref.id === "opengeni" && canSearch(ref));
  const viaDocs =
    servers.get("docs")?.allowedTools?.includes("knowledge_search") === true &&
    toolRefs.some((ref) => ref.id === "docs" && canSearch(ref));
  return viaOpengeni || viaDocs;
}

/**
 * The Knowledge scopes the chat's agent searches: none without Knowledge
 * search; otherwise organization and workspace Knowledge, and in an Only me
 * chat the owner's personal Knowledge too.
 */
export function sessionDetailsKnowledge(
  searches: boolean,
  visibility: "workspace_shared" | "user_private" | null,
): SessionDetailsResponse["knowledge"] {
  if (visibility === null) return null;
  const scopes: SessionDetailsKnowledgeScope[] = searches
    ? [
        "organization",
        "workspace",
        ...(visibility === "user_private" ? (["personal"] as const) : []),
      ]
    : [];
  return { active: scopes.length, scopes };
}

/** The chat's effective MCP servers and tool refs, as its turns resolve them. */
async function sessionDetailsTools(
  deps: { db: Database; settings: Settings },
  input: { workspaceId: string; subjectId: string; session: DetailsSession },
): Promise<{ servers: Map<string, DetailsServer>; toolRefs: DetailsToolRef[] }> {
  const [runtimeSettings, workspace] = await Promise.all([
    settingsWithEnabledCapabilityMcpServers(deps.db, input.workspaceId, deps.settings, {
      subjectId: input.subjectId,
    }),
    requireWorkspace(deps.db, input.workspaceId),
  ]);
  const servers = new Map<string, DetailsServer>();
  for (const server of runtimeSettings.mcpServers)
    servers.set(server.id, {
      id: server.id,
      name: server.name ?? undefined,
      ...(server.allowedTools ? { allowedTools: server.allowedTools } : {}),
      ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
    });
  // The chat's own servers; their stored form carries no tool allowlist.
  for (const server of input.session.mcpServers)
    servers.set(server.id, {
      id: server.id,
      name: server.name ?? undefined,
      ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
    });
  const { toolRefs } = resolveSessionToolPolicy({
    toolPolicy: input.session.toolPolicy,
    sessionTools: input.session.tools,
    availableMcpServerIds: servers.keys(),
    defaultMcpServerIds: workspaceSessionToolPolicyDefaultServerIdsFor(
      runtimeSettings.mcpServers,
      workspace.settings,
    ),
  });
  return { servers, toolRefs };
}

/**
 * The chat's connectors (its effective MCP servers other than the built-in
 * ones) and how many have an account of the reader's, or a shared one, that
 * stopped working, matched as the turn's reconnect notice matches them.
 */
async function sessionDetailsConnections(
  deps: { db: Database; settings: Settings },
  input: { accountId: string; workspaceId: string; subjectId: string },
  tools: { servers: Map<string, DetailsServer>; toolRefs: DetailsToolRef[] },
): Promise<SessionDetailsResponse["connections"]> {
  const connectors = tools.toolRefs.flatMap((ref) => {
    const server = tools.servers.get(ref.id);
    return server && !BUILT_IN_MCP_SERVER_IDS.has(ref.id) ? [server] : [];
  });
  const connectionBacked = connectors.filter((server) => server.connectionRef);
  const inventory =
    connectionBacked.length === 0
      ? []
      : await listConnectionsNeedingReconnect(deps.db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          subjectId: input.subjectId,
          integrationBackends: await nangoBackendsFor(deps.db, deps.settings),
        });
  // Per connector: two connectors of one provider each count when its accounts stopped working.
  const needsReconnect = connectionBacked.filter(
    (server) => mcpAccountsNeedingReconnect([server], inventory).length > 0,
  ).length;
  return { total: connectors.length, needsReconnect };
}

/**
 * The chat's Details panel summary, from stored data only (no model calls).
 * The caller has already authorized reading the chat. Each part is read
 * independently; one that cannot be read is null rather than failing the rest.
 */
export async function readSessionDetails(
  deps: { db: Database; settings: Settings },
  input: { accountId: string; workspaceId: string; subjectId: string; session: DetailsSession },
  onPartFailed?: (part: string, error: unknown) => void,
): Promise<SessionDetailsResponse> {
  const scope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    sessionId: input.session.id,
  };
  const settle = async <T>(part: string, read: () => Promise<T>): Promise<T | null> => {
    try {
      return await read();
    } catch (error) {
      onPartFailed?.(part, error);
      return null;
    }
  };
  const tools = sessionDetailsTools(deps, input);
  // Read by connections and knowledge; each reports its own failure.
  tools.catch(() => undefined);
  const [modelCalls, visibility, connections, searches] = await Promise.all([
    settle("model_calls", () => getLatestSessionModelCallContext(deps.db, scope)),
    input.session.tenancy
      ? input.session.tenancy.visibility === "private"
        ? ("user_private" as const)
        : ("workspace_shared" as const)
      : settle("visibility", () =>
          getSessionVisibility(deps.db, input.workspaceId, input.session.id),
        ),
    settle("connections", async () => sessionDetailsConnections(deps, input, await tools)),
    settle("knowledge", async () =>
      sessionSearchesKnowledge(input.session, (await tools).toolRefs, (await tools).servers),
    ),
  ]);
  return {
    sessionId: input.session.id,
    context: sessionDetailsContext(
      input.session.lastInputTokens,
      modelCalls?.contextSummary ?? null,
    ),
    connections,
    instructions: sessionDetailsInstructions(
      modelCalls?.contributions ?? null,
      input.session.instructions,
    ),
    knowledge: searches === null ? null : sessionDetailsKnowledge(searches, visibility),
  };
}

/**
 * A short-lived, per-process memo of computed details, so reopening the panel
 * or several viewers' refreshes skip the reads. Keyed by reader and by what
 * changes the answer most (the latest input tokens and the tool policy); every
 * read still authorizes the chat before consulting it.
 */
export class SessionDetailsCache {
  private readonly entries = new Map<
    string,
    { expiresAt: number; value: SessionDetailsResponse }
  >();

  constructor(
    private readonly ttlMs = 10_000,
    private readonly maxEntries = 1_000,
    private readonly now: () => number = Date.now,
  ) {}

  key(input: {
    workspaceId: string;
    subjectId: string;
    session: Pick<Session, "id" | "lastInputTokens" | "toolPolicyVersion">;
  }): string {
    return JSON.stringify([
      input.workspaceId,
      input.session.id,
      input.subjectId,
      input.session.lastInputTokens,
      input.session.toolPolicyVersion,
    ]);
  }

  get(key: string): SessionDetailsResponse | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  /** A shorter `ttlMs` suits a result with a part that failed: retried soon, not on every read. */
  set(key: string, value: SessionDetailsResponse, ttlMs = this.ttlMs): void {
    this.entries.delete(key);
    this.entries.set(key, { expiresAt: this.now() + Math.min(ttlMs, this.ttlMs), value });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
