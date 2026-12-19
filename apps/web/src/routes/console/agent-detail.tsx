// Console > Agents > one agent: Settings (the editor), Test, Versions and
// Sessions. The header's one primary is Publish while a draft waits; Export
// as YAML, who manages it and Archive are in the ⋯ menu. A code-managed agent
// opens read-only; an organization owner can move it to Console. A Viewer
// (Console role) sees Settings, Versions and Sessions read-only; an Editor
// also tests and publishes; Archive is for owners and admins.
import type { OrgAgent, OrgAgentPublishOperation } from "@opengeni/contracts";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { BotIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { DestructiveConfirm } from "@opengeni/react/app/components/ui/destructive-confirm";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { Button } from "@opengeni/react/ui/button";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { DetailPage, DetailPageHeader } from "@opengeni/react/ui/detail-page";
import { DropdownMenuItem, DropdownMenuSeparator } from "@opengeni/react/ui/dropdown-menu";
import { LineTabsLink, LineTabsNav } from "@opengeni/react/ui/line-tabs";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { Notice } from "@opengeni/react/ui/notice";
import { MoreMenu } from "@opengeni/react/ui/page-actions";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import { DelayedSkeleton } from "@opengeni/react/ui/content-swap";

import type { ConsoleAgentSearch, ConsoleAgentTab } from "@/lib/console-route";
import { definitionOfVersion, exportedVersion, loadOrgAgentFiles } from "@/lib/organization-agents";
import { moduleLoader, useLoadedModule } from "@/lib/use-loaded-module";
import { AgentSessions } from "./agent-sessions";
import { AgentVersions, PublishDialog, usePublishOperation } from "./agent-versions";
import {
  ConsoleLoadError,
  useConsole,
  useConsoleCan,
  useConsoleQuery,
  useConsoleRead,
  useInvalidateConsoleReads,
  useOrgAgentsApi,
  useOrgAgentsEnabled,
} from "./console-shared";

const TABS: { id: ConsoleAgentTab; label: string }[] = [
  { id: "settings", label: "Settings" },
  { id: "test", label: "Test" },
  { id: "versions", label: "Versions" },
  { id: "sessions", label: "Sessions" },
];

export const MANAGED_BY_CODE = "Managed by code";

/**
 * The Test tab is a chat (about 1.5 MB of chat code). It loads after the page
 * shows, for people who can test, so opening the tab is still immediate.
 */
const testChat = moduleLoader(() => import("./agent-test-chat"));

/**
 * The Settings tab's editor draws the chat's model picker, so its code is
 * the chat's too. It downloads beside the agent's details, and the page keeps
 * its one loading state until both are in.
 */
const agentEditor = moduleLoader(() => import("./agent-editor"));

/** Whether the signed-in person owns this organization (who manages an agent is owner-only). */
export function useIsOrganizationOwner(): boolean {
  const { accessContext } = useAppContext();
  const { organizationId } = useConsole();
  return accessContext.accountGrants.some(
    (grant) =>
      grant.accountId === organizationId &&
      grant.subjectId === accessContext.subjectId &&
      grant.role === "owner",
  );
}

// Nothing here calls the agent routes until the flag is known to be on: they
// answer 404 while it is off.
export function ConsoleAgentRoute() {
  const enabled = useOrgAgentsEnabled();
  return enabled === true ? <AgentDetail /> : <AgentUnavailable loading={enabled === null} />;
}

function AgentUnavailable({ loading }: { loading: boolean }) {
  const { search } = useConsole();
  const navigate = useNavigate();
  const back = {
    label: "Agents",
    onClick: () => void navigate({ to: "/console/agents", search }),
  };
  return (
    <DetailPage back={back} className="px-0 pt-0 max-sm:px-0">
      {loading ? (
        <DelayedSkeleton>
          <div className="flex flex-col gap-3" aria-busy="true">
            <Skeleton className="h-7 w-72" />
            <Skeleton className="h-4 w-56" />
            <Skeleton className="mt-6 h-[420px] w-full rounded-lg" />
          </div>
        </DelayedSkeleton>
      ) : (
        <Notice>Console agents aren't on for this organization.</Notice>
      )}
    </DetailPage>
  );
}

function AgentDetail() {
  const { search } = useConsole();
  const navigate = useNavigate();
  const { agentId = "" } = useParams({ strict: false }) as { agentId?: string };
  const query = useSearch({ strict: false }) as ConsoleAgentSearch;
  const tab = query.tab ?? "settings";
  const api = useOrgAgentsApi();
  const owner = useIsOrganizationOwner();
  const canEdit = useConsoleCan("editor");
  const full = useConsoleCan("full");
  const tabs = canEdit ? TABS : TABS.filter((entry) => entry.id !== "test");
  const shownTab = tabs.some((entry) => entry.id === tab) ? tab : "settings";
  const test = useLoadedModule(testChat, canEdit);
  const AgentTestChat = test.module?.AgentTestChat ?? null;
  const editor = useLoadedModule(agentEditor, true);
  const AgentEditor = editor.module?.AgentEditor ?? null;
  // Opened on Settings, the page shows once the editor can: one loading
  // state. After that, a tab waits for its own code in place.
  const waitForEditor = shownTab === "settings" && !AgentEditor && !editor.error;
  const loaded = useConsoleQuery((signal) => api.getAgent(agentId, signal), [api, agentId]);
  const toolServers = useConsoleRead("tool-servers", [], (signal) => api.listToolServers(signal));
  const [agent, setAgent] = useState<OrgAgent | null>(null);
  const [pageShown, setPageShown] = useState(false);
  const showPage = agent !== null && (pageShown || !waitForEditor);
  useEffect(() => {
    if (showPage) setPageShown(true);
  }, [showPage]);
  const invalidate = useInvalidateConsoleReads();
  // A change here shows on the Agents list too.
  const changed = useCallback(
    (next: OrgAgent) => {
      setAgent(next);
      invalidate("agents");
    },
    [invalidate],
  );
  useEffect(() => {
    if (loaded.data) setAgent(loaded.data);
  }, [loaded.data]);
  // Export as YAML needs the YAML writer; fetch it while the page shows, so
  // the menu item downloads at once.
  useEffect(() => {
    void loadOrgAgentFiles().catch(() => undefined);
  }, []);
  const [dirty, setDirty] = useState(false);
  const [publishing, setPublishing] = useState<number | null>(null);
  const [startedOperation, setStartedOperation] = useState<OrgAgentPublishOperation | null>(null);
  const operation = usePublishOperation(api, agentId, startedOperation);
  const [management, setManagement] = useState<"console" | "code" | null>(null);
  const [archiving, setArchiving] = useState(false);

  const go = useCallback(
    (next: ConsoleAgentSearch) =>
      void navigate({
        to: "/console/agents/$agentId",
        params: { agentId },
        search: { ...search, ...next },
      }),
    [agentId, navigate, search],
  );
  const back = {
    label: "Agents",
    onClick: () => void navigate({ to: "/console/agents", search }),
  };

  if (loaded.error && !agent) {
    return (
      <DetailPage back={back} className="px-0 pt-0 max-sm:px-0">
        <ConsoleLoadError error={loaded.error} onRetry={loaded.reload} />
      </DetailPage>
    );
  }
  if (!agent || !showPage) {
    return (
      <DetailPage back={back} className="px-0 pt-0 max-sm:px-0">
        <DelayedSkeleton>
          <div className="flex flex-col gap-3" aria-busy="true">
            <Skeleton className="h-7 w-72" />
            <Skeleton className="h-4 w-56" />
            <Skeleton className="mt-6 h-[420px] w-full rounded-lg" />
          </div>
        </DelayedSkeleton>
      </DetailPage>
    );
  }

  const code = agent.managedBy === "code";
  const exported = exportedVersion(agent);
  // An agent in team workspaces runs there too: only owners and admins publish it.
  const canPublish = canEdit && (full || agent.workspaceIds.length === 0);
  const draftWaiting =
    agent.publishedVersion === null || agent.latestVersion > agent.publishedVersion;

  return (
    <DetailPage back={back} className="px-0 pt-0 max-sm:px-0">
      <DetailPageHeader
        leading={<LogoTile name={agent.name} icon={<BotIcon />} />}
        title={agent.name}
        chips={
          <>
            {code ? <MetaChip variant="soft">{MANAGED_BY_CODE}</MetaChip> : null}
            {draftWaiting ? (
              <MetaChip variant="outline">Draft v{agent.latestVersion}</MetaChip>
            ) : null}
          </>
        }
        meta={[
          <span key="key" translate="no" className="font-mono">
            {agent.key}
          </span>,
          agent.publishedVersion === null
            ? "Not published"
            : `Published v${agent.publishedVersion}`,
          <RelativeTime key="updated" date={agent.updatedAt} prefix="Updated" />,
        ]}
        actions={
          <>
            {!code && draftWaiting && canPublish ? (
              <Button size="sm" disabled={dirty} onClick={() => setPublishing(agent.latestVersion)}>
                Publish v{agent.latestVersion}
              </Button>
            ) : null}
            <MoreMenu label="More actions">
              {exported ? (
                <DropdownMenuItem
                  onSelect={() => {
                    const definition = definitionOfVersion(exported);
                    void loadOrgAgentFiles().then(
                      ({ downloadOrgAgentFiles }) => {
                        const files = downloadOrgAgentFiles(agent.key, definition);
                        toast.success(`Exported v${exported.version}`, {
                          description: files.join(", "),
                        });
                      },
                      (error: unknown) =>
                        toast.error("Couldn't export", { description: userErrorText(error) }),
                    );
                  }}
                >
                  Export v{exported.version} as YAML
                </DropdownMenuItem>
              ) : null}
              {owner && !code ? (
                <DropdownMenuItem onSelect={() => setManagement("code")}>
                  Manage by code
                </DropdownMenuItem>
              ) : null}
              {full ? (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => setArchiving(true)}>
                    Archive
                  </DropdownMenuItem>
                </>
              ) : null}
            </MoreMenu>
          </>
        }
        tabs={
          <LineTabsNav aria-label="Agent">
            {tabs.map((entry) => (
              <LineTabsLink key={entry.id} asChild active={shownTab === entry.id}>
                <Link
                  to="/console/agents/$agentId"
                  params={{ agentId }}
                  search={{ ...search, tab: entry.id }}
                >
                  {entry.label}
                </Link>
              </LineTabsLink>
            ))}
          </LineTabsNav>
        }
      />

      {code ? (
        <Notice
          className="mt-6"
          title={MANAGED_BY_CODE}
          action={
            owner ? (
              <Button size="sm" variant="outline" onClick={() => setManagement("console")}>
                Manage in Console
              </Button>
            ) : undefined
          }
        >
          {full
            ? "Deploys from your repository change it. Here you can change only where it's available."
            : "Deploys from your repository change it. Here it's read-only."}
        </Notice>
      ) : null}

      {shownTab === "settings" ? (
        AgentEditor ? (
          <AgentEditor
            agent={agent}
            api={api}
            toolServers={toolServers.data?.toolServers ?? null}
            onSaved={changed}
            onDirtyChange={setDirty}
          />
        ) : editor.error ? (
          <div className="mt-6">
            <ConsoleLoadError error={editor.error} onRetry={editor.retry} />
          </div>
        ) : (
          <DelayedSkeleton>
            <Skeleton className="mt-6 h-[420px] w-full rounded-lg" />
          </DelayedSkeleton>
        )
      ) : shownTab === "test" ? (
        AgentTestChat ? (
          <AgentTestChat
            agent={agent}
            api={api}
            toolServers={toolServers.data?.toolServers ?? null}
            unsaved={dirty}
          />
        ) : test.error ? (
          <div className="mt-6">
            <ConsoleLoadError error={test.error} onRetry={test.retry} />
          </div>
        ) : (
          <DelayedSkeleton>
            <Skeleton className="mt-6 h-[420px] w-full rounded-lg" />
          </DelayedSkeleton>
        )
      ) : shownTab === "versions" ? (
        <AgentVersions
          agent={agent}
          api={api}
          from={query.from}
          to={query.to}
          onCompare={(from, to) => go({ tab: "versions", from, to })}
          onPublish={setPublishing}
          operation={operation}
        />
      ) : (
        <AgentSessions
          agent={agent}
          api={api}
          selected={query.session}
          onSelect={(session) => go({ tab: "sessions", ...(session ? { session } : {}) })}
        />
      )}

      <PublishDialog
        agent={agent}
        api={api}
        version={publishing}
        onOpenChange={(open) => {
          if (!open) setPublishing(null);
        }}
        onPublished={(next, started) => {
          changed(next);
          setStartedOperation(started);
          setPublishing(null);
        }}
      />
      <ConfirmDialog
        open={management !== null}
        onOpenChange={(open) => {
          if (!open) setManagement(null);
        }}
        destructive={false}
        title={
          management === "console" ? "Manage this agent in Console?" : "Manage this agent by code?"
        }
        description={
          management === "console"
            ? "You can then edit and publish it here. Code deploys of this agent are refused until an owner switches it back."
            : "It becomes read-only here. Export it as YAML first, then deploy it from your repository."
        }
        confirmLabel={management === "console" ? "Manage in Console" : "Manage by code"}
        pendingLabel="Switching…"
        onConfirm={async () => {
          if (!management) return;
          try {
            const next = await api.setManagement(agent.id, {
              managedBy: management,
              expectedVersion: agent.rowVersion,
            });
            changed(next);
            toast.success(
              management === "console" ? "Managed in Console" : `${MANAGED_BY_CODE} now`,
            );
          } catch (error) {
            toast.error("Couldn't switch who manages it", { description: userErrorText(error) });
            return false;
          }
        }}
      />
      <DestructiveConfirm
        open={archiving}
        onOpenChange={setArchiving}
        title={`Archive ${agent.name}?`}
        consequences={[`New chats can't start with ${agent.key}.`]}
        confirmLabel="Archive agent"
        pendingLabel="Archiving…"
        onConfirm={async () => {
          try {
            await api.archiveAgent(agent.id, agent.rowVersion);
          } catch (error) {
            throw new Error(`Couldn't archive ${agent.name}. ${userErrorText(error)}`, {
              cause: error,
            });
          }
          toast.success(`Archived ${agent.name}`);
          invalidate("agents");
          void navigate({ to: "/console/agents", search });
        }}
      />
    </DetailPage>
  );
}
