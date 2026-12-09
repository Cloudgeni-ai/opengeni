// An agent's Sessions tab: what its chats cost (in total and per version, the
// last 30 days), its chats with the version each runs and what each cost, and
// for a chat that changed the agent's settings, what it changed (the agent's
// value beside the chat's), with a link to the session's Console page.
import type { OrgAgent, OrgAgentSessionEntry, OrgAgentUsageResponse } from "@opengeni/contracts";
import { Link } from "@tanstack/react-router";
import { ArrowLeftIcon, ArrowUpRightIcon } from "lucide-react";

import { Button } from "@opengeni/react/ui/button";
import { DetailSection } from "@opengeni/react/ui/detail-sheet";
import { DiffView } from "@opengeni/react/ui/diff-view";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { ListRow, ListRowSkeleton, RowList } from "@opengeni/react/ui/list-row";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { StatGroup, StatTile } from "@opengeni/react/ui/stat-tile";

import { hasOverrides, overrideEntries, type OrgAgentsApi } from "@/lib/organization-agents";
import {
  ConsoleLoadError,
  ConsoleQueryState,
  EndUserName,
  formatMicros,
  useConsole,
  useConsolePagedRead,
  useConsoleRead,
} from "./console-shared";
import { sessionStatus } from "./sessions";

export const CHANGED_BY_CHAT = "Changed by this chat";

function chatTitle(session: Pick<OrgAgentSessionEntry, "title">): string {
  return session.title?.trim() || "Untitled chat";
}

export function AgentSessions({
  agent,
  api,
  selected,
  onSelect,
}: {
  agent: OrgAgent;
  api: OrgAgentsApi;
  selected: string | undefined;
  onSelect: (sessionId: string | undefined) => void;
}) {
  const page = useConsolePagedRead(
    "agent-sessions",
    [],
    (cursor, signal) => api.listSessions(agent.id, { cursor, ...(signal ? { signal } : {}) }),
    { items: (response) => response.sessions, next: (response) => response.nextCursor },
    { scope: agent.id },
  );
  const rows = page.items;
  const open = selected ? rows.find((session) => session.id === selected) : undefined;

  if (selected && open) {
    return <SessionChanges agent={agent} session={open} onBack={() => onSelect(undefined)} />;
  }

  return (
    <div className="mt-6 flex flex-col gap-6">
      <AgentUsage agent={agent} api={api} />
      <DetailSection title="Sessions">
        <ConsoleQueryState
          query={page.first}
          className="flex flex-col gap-4"
          skeleton={<ListRowSkeleton count={3} />}
          empty={
            rows.length === 0 ? (
              <EmptyState
                title="No sessions yet"
                description="Chats your product starts with this agent appear here."
              />
            ) : null
          }
        >
          <RowList
            variant="table"
            label="Sessions"
            nameLabel="Session"
            columns={[
              { id: "user", label: "End user", width: 176 },
              { id: "version", label: "Version", width: 80 },
              { id: "cost", label: "Cost", width: 96 },
              { id: "updated", label: "Updated", width: 112 },
            ]}
          >
            {rows.map((session) => (
              <ListRow
                key={session.id}
                title={chatTitle(session)}
                // A quiet line under the title, so the title keeps its width.
                meta={hasOverrides(session.overrides) ? [CHANGED_BY_CHAT] : undefined}
                status={sessionStatus(session.status)}
                cells={{
                  user: <EndUserName endUser={session.endUser} />,
                  version: `v${session.agentVersion}`,
                  cost: session.costMicros === undefined ? "—" : formatMicros(session.costMicros),
                  updated: <RelativeTime date={session.updatedAt} />,
                }}
                onOpen={() => onSelect(session.id)}
              />
            ))}
          </RowList>
          {page.moreError ? (
            <ConsoleLoadError error={page.moreError} onRetry={() => void page.loadMore()} />
          ) : page.nextCursor ? (
            <div>
              <Button
                variant="outline"
                size="sm"
                disabled={page.loadingMore}
                onClick={() => void page.loadMore()}
              >
                {page.loadingMore ? "Loading…" : "Show more"}
              </Button>
            </div>
          ) : null}
        </ConsoleQueryState>
      </DetailSection>
    </div>
  );
}

/** 30-day usage totals change slowly: a return to the tab rechecks them at most every 5 minutes. */
export const AGENT_USAGE_STALE_MS = 5 * 60_000;

/** The agent's chats and cost in the last 30 days, in total and per version. */
export function AgentUsage({ agent, api }: { agent: Pick<OrgAgent, "id">; api: OrgAgentsApi }) {
  const usage = useConsoleRead("agent-usage", [], (signal) => api.usage(agent.id, { signal }), {
    scope: agent.id,
    staleTimeMs: AGENT_USAGE_STALE_MS,
  });
  return (
    <ConsoleQueryState query={usage} skeleton={<AgentUsageBody data={null} />}>
      <AgentUsageBody data={usage.data} />
    </ConsoleQueryState>
  );
}

function AgentUsageBody({ data }: { data: OrgAgentUsageResponse | null }) {
  return (
    <div className="flex flex-col gap-4">
      <StatGroup label="Last 30 days" columns={2}>
        <StatTile label="Chats" loading={!data} value={data ? String(data.sessions) : undefined} />
        <StatTile
          label="Cost"
          loading={!data}
          value={data ? formatMicros(data.costMicros) : undefined}
        />
      </StatGroup>
      {data && data.byVersion.length > 0 ? (
        <RowList
          variant="table"
          label="Cost by version"
          nameLabel="Version"
          columns={[
            { id: "chats", label: "Chats", width: 96 },
            { id: "cost", label: "Cost", width: 112 },
          ]}
        >
          {data.byVersion.map((entry) => (
            <ListRow
              key={entry.version}
              title={`v${entry.version}`}
              cells={{ chats: String(entry.sessions), cost: formatMicros(entry.costMicros) }}
            />
          ))}
        </RowList>
      ) : null}
    </div>
  );
}

/** One chat: what it changed from its agent version, setting by setting. */
export function SessionChanges({
  agent,
  session,
  onBack,
}: {
  agent: Pick<OrgAgent, "name">;
  session: OrgAgentSessionEntry;
  onBack: () => void;
}) {
  const { search } = useConsole();
  const entries = overrideEntries(session.overrides);
  return (
    <DetailSection
      title={chatTitle(session)}
      description={
        entries.length > 0
          ? `Runs v${session.agentVersion} of ${agent.name}, with the changes below.`
          : `Runs v${session.agentVersion} of ${agent.name} as published.`
      }
      action={
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="sm" onClick={onBack}>
            <ArrowLeftIcon aria-hidden="true" />
            Sessions
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link
              to="/console/sessions/$workspaceId/$sessionId"
              params={{ workspaceId: session.workspaceId, sessionId: session.id }}
              search={search}
            >
              <ArrowUpRightIcon aria-hidden="true" />
              Open session
            </Link>
          </Button>
        </div>
      }
    >
      {entries.length > 0 ? (
        <div className="flex flex-col gap-4">
          <MetaChip variant="soft" className="self-start">
            {CHANGED_BY_CHAT}
          </MetaChip>
          {entries.map((entry) => (
            <DiffView
              key={entry.setting}
              title={entry.label}
              meta="Agent → this chat"
              before={entry.agent}
              after={entry.chat}
              format={entry.setting === "instructions" ? "text" : "code"}
              context={Infinity}
            />
          ))}
        </div>
      ) : null}
    </DetailSection>
  );
}
