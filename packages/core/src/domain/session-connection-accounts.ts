import type {
  AccessGrant,
  ConnectionAccountIntent,
  McpConnectionAccountBinding,
  McpConnectionAccountSelection,
  McpPersonalConnectionDelegation,
  ResourceRef,
  ToolRef,
} from "@opengeni/contracts";
import { GOOGLE_DRIVE_PUBLICATION_SERVER_ID } from "@opengeni/contracts/google-drive";
import { PERSONAL_GITHUB_CONNECTION_SURFACE_ID } from "@opengeni/contracts/personal-github";
import { type Settings } from "@opengeni/config";
import {
  requireSession,
  requireWorkspace,
  stagedRealtimeConnectionAccountIntent,
  type Database,
  type ClaimSessionWorkForAttemptInput,
} from "@opengeni/db";
import { settingsWithEnabledCapabilityMcpServers } from "./capabilities/runtime-servers";
import { ConnectionAccountReads } from "./connection-account-reads";
import {
  ConnectionAccountSelectionError,
  freezeConnectionAccounts,
  personalConnectionDelegationSourceForGrant,
} from "./personal-connection-delegations";
import { personalGitHubRepositoryResources } from "./resources";
import { sessionToolsForConnectionAccounts } from "./sessions/connector-picks";
import { settingsWithSessionMcpServerMetadata } from "./sessions/mcp-servers";
import { workspaceSessionToolPolicyDefaultServerIdsFor } from "./session-tool-policy";

/** Freeze the authenticated request's eligible accounts before starting voice.
 * The resulting lease snapshot, not a later participant or ambient connection,
 * supplies authority to both live delegations and automatic transcript handoff,
 * until the call's owner types a message, whose own accounts then apply.
 * A voice-first chat's creator keeps the account picks of their create request
 * until the chat has a turn; they are checked again here exactly as a
 * follow-up turn's are, against that person's own current accounts. A pick
 * that can no longer be used is left out with its connector, as on that turn,
 * and never stops the call. */
export async function freezeSessionRealtimeConnectionAccounts(input: {
  db: Database;
  settings: Settings;
  grant: AccessGrant;
  workspaceId: string;
  sessionId: string;
}) {
  const { db, settings, grant, workspaceId, sessionId } = input;
  const session = await requireSession(db, workspaceId, sessionId);
  const workspace = await requireWorkspace(db, workspaceId);
  const capabilitySettings = await settingsWithEnabledCapabilityMcpServers(
    db,
    workspaceId,
    settings,
    {
      subjectId: grant.subjectId,
    },
  );
  const runtimeSettings = settingsWithSessionMcpServerMetadata(
    capabilitySettings,
    session.mcpServers,
  );
  const tools = sessionToolsForConnectionAccounts({
    session,
    runtimeMcpServers: runtimeSettings.mcpServers,
    defaultMcpServerIds: workspaceSessionToolPolicyDefaultServerIdsFor(
      capabilitySettings.mcpServers,
      workspace.settings,
    ),
  });
  const source = personalConnectionDelegationSourceForGrant(grant);
  const staged =
    source.kind === "subject"
      ? await stagedRealtimeConnectionAccountIntent(db, {
          workspaceId,
          sessionId,
          subjectId: source.subjectId,
        })
      : null;
  const freeze = async () =>
    await freezeConnectionAccounts({
      db,
      settings: runtimeSettings,
      accountId: grant.accountId,
      workspaceId,
      tools,
      resources: session.resources,
      source,
      targetSessionId: sessionId,
      unusablePersonalRepositories: "omit",
    });
  if (!staged) return await freeze();
  // The picks resolve exactly as on the creator's follow-up turn: a pick for a
  // connector the chat no longer uses doesn't apply, and a pick that can no
  // longer be used is left out with its connector, never replaced by another
  // account, while every other pick still applies.
  const resolved = await resolveContinuedConnectionAccounts({
    db,
    settings,
    accountId: grant.accountId,
    workspaceId,
    sessionId,
    intent: staged,
  });
  return {
    mcpAccountBindings: resolved.mcpAccountBindings,
    personalConnectionDelegations: resolved.personalConnectionDelegations,
    // Every pick, including any left out: the call's turns re-resolve it and
    // narrow to the same accounts, never widen to the connector's defaults.
    connectionAccountIntent: staged,
  };
}

/** One connector a continued turn runs without, and why. */
export type ContinuedConnectionAccountGap = {
  serverId: string;
  /** The picked account that can no longer be used; null when none was picked. */
  connectionId: string | null;
  reason: string;
};

/**
 * Accounts for a turn that continues earlier work in this session: a goal
 * continuation, a wait wake-up, a command or child result, or informational
 * input delivered into the person's last message. It resolves the carried
 * intent exactly as that person's next message with the same picks would be
 * resolved now, against the session's current connectors and the person's
 * current accounts. Nothing from an earlier turn's accounts is copied.
 *
 * A picked account that can no longer be used is never replaced by another
 * account. The connector keeps the person's other picks that still work, as a
 * new message with the same picks would; with none left it is left out of
 * this turn. The same applies to a connector whose account can no longer be
 * chosen automatically (for example several accounts now match and none was
 * picked). Every other connector is unaffected. Each left-out pick or
 * connector is recorded as a gap.
 *
 * `db` is the claim transaction, so every read runs one at a time. The
 * resolution shares its reads (`ConnectionAccountReads`): membership, the
 * Personal-workspace check, the person's accounts and logins, and connection
 * metadata are each read once, in as few scopes as their security contexts
 * allow, however many connectors and retries the resolution has.
 */
export async function resolveContinuedConnectionAccounts(input: {
  db: Database;
  settings: Settings;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  intent: ConnectionAccountIntent;
  /** Only the owning claim supplies this, from its still-locked session row. */
  claimedSession?: Parameters<
    NonNullable<ClaimSessionWorkForAttemptInput["resolveContinuedConnectionAccounts"]>
  >[1]["session"];
}): Promise<{
  mcpAccountBindings: McpConnectionAccountBinding[] | null;
  personalConnectionDelegations: McpPersonalConnectionDelegation[];
  /** Connectors the turn runs without, because their account cannot be used. */
  gaps: ContinuedConnectionAccountGap[];
}> {
  const { db, settings, accountId, workspaceId, sessionId, intent } = input;
  const principalSubjectId =
    intent.principal.kind === "subject" ? intent.principal.subjectId : null;
  const session = input.claimedSession ?? (await requireSession(db, workspaceId, sessionId));
  const workspace = await requireWorkspace(db, workspaceId);
  const reads = new ConnectionAccountReads(db);
  const capabilitySettings = await settingsWithEnabledCapabilityMcpServers(
    db,
    workspaceId,
    settings,
    {
      ...(principalSubjectId ? { subjectId: principalSubjectId } : {}),
      oneReadAtATime: true,
      // The workspace row just read names its organization.
      accountId: workspace.accountId,
      connectionAccountReads: reads,
    },
  );
  const runtimeSettings = settingsWithSessionMcpServerMetadata(
    capabilitySettings,
    session.mcpServers,
  );
  let tools: ToolRef[] = sessionToolsForConnectionAccounts({
    session,
    runtimeMcpServers: runtimeSettings.mcpServers,
    defaultMcpServerIds: workspaceSessionToolPolicyDefaultServerIdsFor(
      capabilitySettings.mcpServers,
      workspace.settings,
    ),
  });
  const withoutPersonalRepositories = (from: ResourceRef[]) => {
    const personal = new Set<ResourceRef>(personalGitHubRepositoryResources(from));
    return from.filter((resource) => !personal.has(resource));
  };
  // Work without a person behind it never uses a personal repository grant.
  let resources: ResourceRef[] = principalSubjectId
    ? session.resources
    : withoutPersonalRepositories(session.resources);
  // A pick for a connector the session no longer uses does not apply.
  const applies = (selection: McpConnectionAccountSelection) =>
    selection.serverId === GOOGLE_DRIVE_PUBLICATION_SERVER_ID
      ? false
      : selection.serverId === PERSONAL_GITHUB_CONNECTION_SURFACE_ID
        ? personalGitHubRepositoryResources(resources).length > 0
        : tools.some((tool) => tool.kind === "mcp" && tool.id === selection.serverId);
  let selections = intent.selections.filter(applies);
  const gaps: ContinuedConnectionAccountGap[] = [];
  // Each round removes at least one connector or pick, so this always ends.
  for (let round = 0; ; round += 1) {
    try {
      const resolved = await freezeConnectionAccounts({
        db,
        accountId,
        workspaceId,
        settings: runtimeSettings,
        tools,
        resources,
        source: principalSubjectId
          ? { kind: "subject", subjectId: principalSubjectId, accountId }
          : { kind: "none" },
        targetSessionId: sessionId,
        authoritySelections: selections,
        reads,
        // A pick that stopped working is left out exactly as on a new message:
        // its connector keeps only the other picks that still work.
        unusableSelections: "omit",
        // The chat keeps the repository; this turn's Git for it stops.
        unusablePersonalRepositories: "omit",
      });
      return {
        mcpAccountBindings: resolved.mcpAccountBindings,
        personalConnectionDelegations: resolved.personalConnectionDelegations,
        gaps: [
          ...gaps,
          ...resolved.omittedSelections.map((account) => ({
            serverId: account.serverId,
            connectionId: account.connectionId,
            reason: account.reason,
          })),
        ],
      };
    } catch (error) {
      if (!(error instanceof ConnectionAccountSelectionError)) throw error;
      const named = error.diagnostic.accounts.filter(
        (account) =>
          account.connectionId === null ||
          selections.some(
            (selection) =>
              selection.serverId === account.serverId &&
              selection.connectionId === account.connectionId,
          ),
      );
      // The person lost access to this workspace: none of their picks can be used.
      const unusable =
        named.length > 0
          ? named
          : error.diagnostic.reason === "owner_access_unavailable"
            ? selections.map((selection) => ({ ...selection, reason: error.diagnostic.reason }))
            : [];
      if (unusable.length === 0 || round > intent.selections.length + tools.length + 2) throw error;
      gaps.push(
        ...unusable.map((account) => ({
          serverId: account.serverId,
          connectionId: account.connectionId,
          reason: account.reason,
        })),
      );
      // Drop only the unusable picks while the connector has another pick
      // left; drop the connector when none remain (no pick would mean its
      // defaults, which would widen the person's choice).
      const unusablePick = (selection: McpConnectionAccountSelection) =>
        unusable.some(
          (account) =>
            account.serverId === selection.serverId &&
            (account.connectionId === null || account.connectionId === selection.connectionId),
        );
      const kept = selections.filter((selection) => !unusablePick(selection));
      const dropped = new Set(
        unusable
          .map((account) => account.serverId)
          .filter((serverId) => !kept.some((selection) => selection.serverId === serverId)),
      );
      selections = kept.filter((selection) => !dropped.has(selection.serverId));
      tools = tools.filter((tool) => !(tool.kind === "mcp" && dropped.has(tool.id)));
      if (dropped.has(PERSONAL_GITHUB_CONNECTION_SURFACE_ID)) {
        resources = withoutPersonalRepositories(resources);
      }
    }
  }
}
