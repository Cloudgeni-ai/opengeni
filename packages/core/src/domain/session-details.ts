import type { Settings } from "@opengeni/config";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  type ModelContextContributionSummary,
  type ModelContextUsageSummary,
  type Session,
  type SessionContextPartId,
  type SessionDetailsKnowledgeScope,
  type SessionDetailsResponse,
} from "@opengeni/contracts";
import {
  getLatestSessionContextContributions,
  getLatestSessionModelContextUsage,
  getSessionVisibility,
  requireWorkspace,
  type Database,
} from "@opengeni/db";
import { settingsWithEnabledCapabilityMcpServers } from "./capabilities";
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
 * Scale local estimates to the provider's count, exactly. Items whose size
 * could not be estimated (images, files, encrypted reasoning) take the
 * unexplained remainder in proportion to their number; otherwise every part
 * scales together. Largest-remainder rounding keeps the sum exact. Largest
 * first, zero parts omitted.
 */
export function scaleContextParts(
  parts: NonNullable<ModelContextUsageSummary["parts"]>,
  usedTokens: number,
): { id: SessionContextPartId; tokens: number }[] | null {
  if (!Number.isSafeInteger(usedTokens) || usedTokens <= 0 || parts.length === 0) return null;
  const known = parts.reduce((sum, part) => sum + part.estimatedTokens, 0);
  const unknown = parts.reduce((sum, part) => sum + part.unknownItems, 0);
  const residual = usedTokens - known;
  let weights: number[];
  if (residual > 0 && unknown > 0) {
    weights = parts.map((part) => part.estimatedTokens + (residual * part.unknownItems) / unknown);
  } else if (known > 0) {
    weights = parts.map((part) => (part.estimatedTokens * usedTokens) / known);
  } else {
    return null;
  }
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (!(total > 0)) return null;
  const exact = weights.map((weight) => (weight * usedTokens) / total);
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

export function sessionDetailsContext(
  lastInputTokens: number | null,
  usage: { capturedAt: string; summary: ModelContextUsageSummary | null } | null,
): SessionDetailsResponse["context"] {
  if (lastInputTokens === null || !Number.isSafeInteger(lastInputTokens) || lastInputTokens <= 0)
    return null;
  const summary = usage?.summary ?? null;
  return {
    usedTokens: lastInputTokens,
    windowTokens: summary?.windowTokens ?? null,
    compactAtTokens: summary?.compactAtTokens ?? null,
    parts: summary?.parts ? scaleContextParts(summary.parts, lastInputTokens) : null,
    capturedAt: usage?.capturedAt ?? null,
  };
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

/**
 * The Knowledge scopes the chat's agent searches: none without the
 * knowledge_search tool; otherwise organization and workspace Knowledge, and
 * in an Only me chat the owner's personal Knowledge too.
 */
export function sessionDetailsKnowledge(
  session: Pick<DetailsSession, "firstPartyMcpTools" | "firstPartyMcpPermissions">,
  visibility: "workspace_shared" | "user_private" | null,
): SessionDetailsResponse["knowledge"] {
  if (visibility === null) return null;
  const permissions = session.firstPartyMcpPermissions ?? DEFAULT_FIRST_PARTY_MCP_PERMISSIONS;
  const searches =
    session.firstPartyMcpTools.includes("knowledge_search") &&
    (permissions as readonly string[]).includes("documents:search");
  const scopes: SessionDetailsKnowledgeScope[] = searches
    ? [
        "organization",
        "workspace",
        ...(visibility === "user_private" ? (["personal"] as const) : []),
      ]
    : [];
  return { active: scopes.length, scopes };
}

/**
 * The chat's connectors (its effective MCP servers other than the built-in
 * ones) and how many have an account of the reader's, or a shared one, that
 * stopped working. Uses the same pairing as the turn's reconnect notice.
 */
async function sessionDetailsConnections(
  deps: { db: Database; settings: Settings },
  input: { accountId: string; workspaceId: string; subjectId: string; session: DetailsSession },
): Promise<SessionDetailsResponse["connections"]> {
  const [runtimeSettings, workspace] = await Promise.all([
    settingsWithEnabledCapabilityMcpServers(deps.db, input.workspaceId, deps.settings, {
      subjectId: input.subjectId,
    }),
    requireWorkspace(deps.db, input.workspaceId),
  ]);
  const servers = new Map<
    string,
    { id: string; name?: string | undefined; connectionRef?: { providerDomain: string } }
  >();
  for (const server of runtimeSettings.mcpServers)
    servers.set(server.id, {
      id: server.id,
      name: server.name ?? undefined,
      ...(server.connectionRef ? { connectionRef: server.connectionRef } : {}),
    });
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
  const connectors = toolRefs.flatMap((ref) => {
    const server = servers.get(ref.id);
    return server && !BUILT_IN_MCP_SERVER_IDS.has(ref.id) ? [server] : [];
  });
  const connectionBacked = connectors.filter((server) => server.connectionRef);
  const broken =
    connectionBacked.length === 0
      ? []
      : mcpAccountsNeedingReconnect(
          connectionBacked,
          await listConnectionsNeedingReconnect(deps.db, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            subjectId: input.subjectId,
            integrationBackends: await nangoBackendsFor(deps.db, deps.settings),
          }),
        );
  return {
    total: connectors.length,
    needsReconnect: new Set(broken.map((account) => account.connector.id)).size,
  };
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
  const [usage, contributions, visibility, connections] = await Promise.all([
    input.session.lastInputTokens === null
      ? null
      : settle("context", () => getLatestSessionModelContextUsage(deps.db, scope)),
    settle("instructions", () => getLatestSessionContextContributions(deps.db, scope)),
    input.session.tenancy
      ? input.session.tenancy.visibility === "private"
        ? ("user_private" as const)
        : ("workspace_shared" as const)
      : settle("knowledge", () =>
          getSessionVisibility(deps.db, input.workspaceId, input.session.id),
        ),
    settle("connections", () => sessionDetailsConnections(deps, input)),
  ]);
  return {
    sessionId: input.session.id,
    context: sessionDetailsContext(input.session.lastInputTokens, usage),
    connections,
    instructions: sessionDetailsInstructions(contributions, input.session.instructions),
    knowledge: sessionDetailsKnowledge(input.session, visibility),
  };
}

/**
 * A short-lived, per-process memo of computed details, so reopening the panel
 * or several viewers' refreshes skip the reads. Keyed by reader and by what
 * changes the answer most (the latest input tokens and the tool policy); every
 * read still authorizes the chat before consulting it.
 */
export class SessionDetailsCache {
  private readonly entries = new Map<string, { at: number; value: SessionDetailsResponse }>();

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
    if (this.now() - entry.at >= this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: SessionDetailsResponse): void {
    this.entries.delete(key);
    this.entries.set(key, { at: this.now(), value });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
