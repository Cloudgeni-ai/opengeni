import type { ConsoleRange, ConsoleWorkspace, ConsoleWorkspaceKind } from "@opengeni/sdk";
import { useNavigate } from "@tanstack/react-router";
import { Building2Icon } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { userErrorText } from "@opengeni/react/ui/api-error";
import { listSearchKey, useListSearch } from "@opengeni/react/app/lib/list-search";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { DropdownMenuItem } from "@opengeni/react/ui/dropdown-menu";
import { EmptyState } from "@opengeni/react/ui/empty-state";
import { ListRow, ListRowSkeleton, RowList } from "@opengeni/react/ui/list-row";
import { MetaChip } from "@opengeni/react/ui/meta-chip";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { Toolbar, ToolbarGroup, ToolbarSearch } from "@opengeni/react/ui/toolbar";

import {
  CONSOLE_RANGES,
  ConsolePage,
  ConsoleQueryState,
  formatCount,
  formatMicros,
  invalidateConsoleReads,
  RangeControl,
  useConsole,
  useConsoleCan,
  useConsoleRead,
  WorkspaceName,
  WORKSPACE_LIST_READS,
} from "./console-shared";

type KindFilter = "all" | ConsoleWorkspaceKind;

const LIST_PARAMS = ["q", "kind", "range"] as const;

export function workspaceKindLabel(kind: ConsoleWorkspaceKind): string {
  return kind === "managed" ? "Managed by product" : "Team";
}

export function ConsoleWorkspacesRoute() {
  const { client, organizationId, search } = useConsole();
  // Viewers and Editors read workspaces and their cost; only owners and admins
  // mark them and see the keys that created them.
  const full = useConsoleCan("full");
  const navigate = useNavigate();
  // Search, kind and range are the address's, so Back from a workspace's
  // sessions finds them.
  const list = useListSearch(listSearchKey("console-workspaces", organizationId), LIST_PARAMS);
  const range: ConsoleRange =
    CONSOLE_RANGES.find((each) => each.value === list.values.range)?.value ?? "30d";
  const setRange = (next: ConsoleRange) => list.set({ range: next === "30d" ? "" : next });
  const kind: KindFilter =
    list.values.kind === "managed" || list.values.kind === "team" ? list.values.kind : "all";
  const setKind = (next: KindFilter) => list.set({ kind: next === "all" ? "" : next });
  const [switching, setSwitching] = useState<ConsoleWorkspace | null>(null);
  const query = list.values.q;
  const setQuery = (q: string) => list.set({ q });
  const workspaces = useConsoleRead("workspaces", [range, kind], (signal) =>
    client.listConsoleWorkspaces(organizationId, { range, kind, signal }),
  );
  const keys = useConsoleRead("organization-api-keys", [full], async () =>
    full ? await client.listOrganizationApiKeys(organizationId) : [],
  );
  const keyNames = useMemo(
    () => new Map((keys.data ?? []).map((key) => [key.id, key.name])),
    [keys.data],
  );
  const needle = query.trim().toLowerCase();
  const rows = (workspaces.data?.workspaces ?? []).filter(
    (workspace) =>
      !needle ||
      [workspace.name, workspace.externalId, workspace.id].some((value) =>
        value?.toLowerCase().includes(needle),
      ),
  );
  const nextKind: ConsoleWorkspaceKind = switching?.kind === "managed" ? "team" : "managed";

  return (
    <ConsolePage>
      <PageHeader
        title="Workspaces"
        icon={<Building2Icon />}
        description="Spend and activity per workspace"
        actions={<RangeControl value={range} onChange={setRange} />}
      />
      <Toolbar>
        <ToolbarSearch
          value={query}
          onValueChange={setQuery}
          placeholder="Search workspaces"
          aria-label="Search workspaces"
        />
        <ToolbarGroup align="end">
          <SegmentedControl
            aria-label="Workspace kind"
            options={[
              { value: "all", label: "All" },
              { value: "managed", label: "Managed by product" },
              { value: "team", label: "Team" },
            ]}
            value={kind}
            onValueChange={(value) => setKind(value as KindFilter)}
          />
        </ToolbarGroup>
      </Toolbar>
      <ConsoleQueryState
        query={workspaces}
        skeleton={<ListRowSkeleton count={5} />}
        empty={
          rows.length === 0 ? (
            <EmptyState
              variant="page"
              icon={<Building2Icon />}
              title={needle ? "No workspaces match" : "No workspaces here"}
              description={
                kind === "managed"
                  ? "Workspaces your product creates with an API key show up here."
                  : undefined
              }
            />
          ) : null
        }
      >
        <RowList
          variant="table"
          label="Workspaces"
          nameLabel="Workspace"
          columns={[
            { id: "kind", label: "Kind", width: 160 },
            { id: "key", label: "Created by key", width: 140 },
            { id: "sessions", label: "Sessions", width: 80, align: "end" },
            { id: "spend", label: "Spend", width: 88, align: "end", leadsWhenFolded: true },
            { id: "activity", label: "Last activity", width: 112, align: "end" },
          ]}
        >
          {rows.map((workspace) => (
            <ListRow
              key={workspace.id}
              title={<WorkspaceName name={workspace.name} />}
              cells={{
                kind: <MetaChip variant="soft">{workspaceKindLabel(workspace.kind)}</MetaChip>,
                key: workspace.createdByApiKeyId
                  ? (keyNames.get(workspace.createdByApiKeyId) ?? "—")
                  : "—",
                sessions: formatCount(workspace.sessions),
                spend: formatMicros(workspace.spendMicros),
                activity: workspace.lastActivityAt ? (
                  <RelativeTime date={workspace.lastActivityAt} />
                ) : (
                  "—"
                ),
              }}
              {...(workspace.kind === "managed"
                ? {
                    onOpen: () =>
                      void navigate({
                        to: "/console/sessions",
                        search: { ...search, workspace: workspace.id },
                      }),
                  }
                : {})}
              menu={
                full ? (
                  <DropdownMenuItem onSelect={() => setSwitching(workspace)}>
                    {workspace.kind === "managed"
                      ? "Mark as team workspace"
                      : "Mark as managed by product"}
                  </DropdownMenuItem>
                ) : undefined
              }
            />
          ))}
        </RowList>
      </ConsoleQueryState>
      <ConfirmDialog
        open={switching !== null}
        onOpenChange={(open) => {
          if (!open) setSwitching(null);
        }}
        destructive={false}
        title={
          switching
            ? `Mark ${switching.name} as ${nextKind === "managed" ? "managed by product" : "a team workspace"}?`
            : ""
        }
        description={
          nextKind === "managed"
            ? "Its sessions become reviewable in Console, at your organization's review level."
            : "Its sessions leave Console. Only counts and spend stay here."
        }
        confirmLabel={nextKind === "managed" ? "Mark as managed" : "Mark as team"}
        pendingLabel="Saving…"
        onConfirm={async () => {
          if (!switching) return;
          try {
            await client.updateConsoleWorkspace(organizationId, switching.id, { kind: nextKind });
            toast.success(`${switching.name} is now ${workspaceKindLabel(nextKind).toLowerCase()}`);
            // The kind moves the workspace between lists and the summary's counts.
            void invalidateConsoleReads(client, organizationId, ...WORKSPACE_LIST_READS);
          } catch (error) {
            toast.error("The workspace wasn't changed", { description: userErrorText(error) });
            return false;
          }
        }}
      />
    </ConsolePage>
  );
}
