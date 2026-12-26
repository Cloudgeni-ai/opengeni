// Sidebar: the links and groups above your chats (docs/sidebar-layout.md).
// "Yours" is the workspace default with your own changes (add, hide,
// reorder, reset); admins also edit the "Workspace default" everyone starts
// from. Items you can change are renamed in place and take an icon. The
// header's More holds the rest: whether chats group under their app in the
// Sessions list, which menu entries show, and Reset.
import { hiddenNavEntriesWith } from "@/components/rail/hidden-nav-entries";
import {
  AppWindowIcon,
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  FolderIcon,
  LinkIcon,
  ListIcon,
  PlusIcon,
} from "lucide-react";
import { useRouter } from "@tanstack/react-router";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import type {
  NewSidebarItem,
  ResolvedSidebarItem,
  SidebarLayoutChange,
  SidebarLiveListKind,
  SidebarLayoutResponse,
} from "@opengeni/sdk";
import { agentInitialsAvatar } from "@opengeni/contracts";
import {
  isSidebarAppPath,
  isSidebarExternalUrl,
  readResolvedSidebarOptions,
  SIDEBAR_LABEL_MAX_CHARS,
  SIDEBAR_NAV_ENTRIES,
  type SidebarAppsPlacement,
  type SidebarNavEntry,
} from "@opengeni/contracts/sidebar-layout";
import { AppsPlacementSubmenu } from "@opengeni/react/app/components/rail/session-browse-order-controls";
import { appsPlacementChange } from "@/components/sidebar-layout/apps-placement-change";
import { useAppContext } from "@opengeni/react/app/app-context";
import { AppAvatar } from "@opengeni/react/app/components/artifacts/app-avatar";
import { SessionAvatar } from "@opengeni/react/app/components/session/session-avatar";
import { Button } from "@opengeni/react/ui/button";
import { ConfirmDialog } from "@opengeni/react/ui/confirm-dialog";
import { ContentPage } from "@opengeni/react/ui/content-layout";
import {
  DropdownMenu,
  DropdownMenuCheck,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@opengeni/react/ui/dropdown-menu";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { Field, TextInput } from "@opengeni/react/ui/field";
import { MoreMenu, RowButton } from "@opengeni/react/ui/page-actions";
import { PageHeader } from "@opengeni/react/ui/page-header";
import { RetryLink } from "@opengeni/react/ui/retry-button";
import { Section } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SelectMenu } from "@opengeni/react/ui/select-menu";
import { listedApp, useSidebarLayout } from "@/components/sidebar-layout/use-sidebar-layout";
import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { inAppLinkPath } from "@/components/sidebar-layout/in-app-link";
import { IconMenu, SidebarIcon } from "@/components/sidebar-layout/sidebar-icons";
import { MoveToGroupMenu, type SidebarGroupChoice } from "@/components/sidebar-layout/group-menu";
import { appPagePaths, typedPagePath } from "@/components/sidebar-layout/app-pages";
import { pathHasAppPage } from "@/lib/onboarding-return";

type Scope = "personal" | "workspace";
type AddKind = "app" | "agent" | "link" | "group" | "live_list";

const ADD_LABELS: Record<AddKind, string> = {
  app: "App",
  agent: "Agent",
  link: "Link",
  group: "Group",
  live_list: "List",
};

const LIST_OPTIONS: { value: SidebarLiveListKind; label: string }[] = [
  { value: "pinned_apps", label: "Pinned apps" },
  { value: "recent_apps", label: "Recent apps" },
];

const TOP_LEVEL = "__top";

function itemIcon(
  item: ResolvedSidebarItem,
  hasPage: (pathname: string) => boolean,
  workspaceId: string,
  layout: SidebarLayoutResponse,
) {
  const className = "size-4 shrink-0 text-fg-muted";
  if ((item.type === "app" || item.type === "link" || item.type === "group") && item.icon)
    return <SidebarIcon name={item.icon} fallback={AppWindowIcon} className={className} />;
  if (item.type === "agent")
    return (
      <SessionAvatar
        avatar={item.avatar}
        name={item.label}
        workspaceId={workspaceId}
        seed={item.agentId}
        size="xs"
      />
    );
  if (item.type === "group") return <FolderIcon aria-hidden="true" className={className} />;
  if (item.type === "link")
    return inAppLinkPath(item.url, window.location.origin, hasPage) !== null ? (
      <LinkIcon aria-hidden="true" className={className} />
    ) : (
      <ArrowUpRightIcon aria-hidden="true" className={className} />
    );
  if (item.type === "live_list") return <ListIcon aria-hidden="true" className={className} />;
  return (
    <AppAvatar
      app={{ id: item.appId, title: item.label, avatar: listedApp(layout, item.appId)?.avatar }}
      workspaceId={workspaceId}
      size="xs"
      fallback={<AppWindowIcon aria-hidden="true" className={className} />}
    />
  );
}

function itemDetail(item: ResolvedSidebarItem): string | null {
  if (item.type === "app") return item.path;
  if (item.type === "link") return item.url.replace(/^https:\/\//u, "");
  if (item.type === "live_list") return `Up to ${item.limit}`;
  return null;
}

/** An item's name, edited in place: Enter or leaving the field saves, Escape cancels. */
export function RenameField({
  label,
  group = true,
  onSave,
  onDone,
}: {
  label: string;
  /** A group's name (the default) or another item's. */
  group?: boolean;
  onSave: (label: string) => void;
  onDone: () => void;
}) {
  const [value, setValue] = useState(label);
  const input = useRef<HTMLInputElement>(null);
  // The menu that opened it hands focus back to its button as it closes;
  // take it after that.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      input.current?.focus();
      input.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  // Enter saves and closes the field; the blur that may follow must not save again.
  const finished = useRef(false);
  const finish = (next: string | null) => {
    if (finished.current) return;
    finished.current = true;
    if (next && next !== label) onSave(next);
    onDone();
  };
  const save = () => finish(value.trim());
  return (
    <TextInput
      ref={input}
      aria-label={group ? "Group name" : "Name"}
      value={value}
      maxLength={SIDEBAR_LABEL_MAX_CHARS}
      onChange={(event) => setValue(event.target.value)}
      onBlur={save}
      onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key === "Enter") {
          event.preventDefault();
          save();
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(null);
        }
      }}
      className="h-8"
    />
  );
}

function ItemRow({
  item,
  siblings,
  parentId,
  groups,
  indent,
  scope,
  workspaceId,
  layout,
  onChange,
}: {
  item: ResolvedSidebarItem;
  /** The ids of the item's level, in order; moves name a neighbour. */
  siblings: readonly string[];
  /** The item's group, or null at the top level. */
  parentId: string | null;
  /** The groups at this scope, for Move to group. */
  groups: readonly SidebarGroupChoice[];
  indent?: boolean;
  scope: Scope;
  workspaceId: string;
  /** Names the apps' own icons. */
  layout: SidebarLayoutResponse;
  onChange: (changes: SidebarLayoutChange[]) => void;
}) {
  const router = useRouter();
  const [renaming, setRenaming] = useState(false);
  const detail = itemDetail(item);
  const index = siblings.indexOf(item.id);
  const previous = index > 0 ? siblings[index - 1] : undefined;
  const following = index >= 0 ? siblings[index + 1] : undefined;
  const fromWorkspace = scope === "personal" && item.origin === "workspace";
  // The default's items are edited in the workspace default; yours, here.
  const canEdit = !fromWorkspace;
  return (
    <div
      className={
        indent
          ? "flex min-h-12 items-center gap-3 py-2 pl-7"
          : "flex min-h-12 items-center gap-3 py-2"
      }
    >
      {itemIcon(item, (path) => pathHasAppPage(router, path), workspaceId, layout)}
      {renaming ? (
        <div className="min-w-0 flex-1">
          <RenameField
            label={item.label}
            group={item.type === "group"}
            onSave={(label) => onChange([{ op: "update", itemId: item.id, label }])}
            onDone={() => setRenaming(false)}
          />
        </div>
      ) : (
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-fg">{item.label}</div>
          {detail || fromWorkspace ? (
            <div className="truncate text-xs text-fg-muted">
              {[fromWorkspace ? "Workspace" : null, detail].filter(Boolean).join(" · ")}
            </div>
          ) : null}
        </div>
      )}
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`Move ${item.label} up`}
        disabled={previous === undefined}
        onClick={() => onChange([{ op: "move", itemId: item.id, beforeId: previous }])}
        className="text-fg-subtle hover:text-fg pointer-coarse:size-11"
      >
        <ArrowUpIcon />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`Move ${item.label} down`}
        disabled={following === undefined}
        onClick={() => onChange([{ op: "move", itemId: item.id, afterId: following }])}
        className="text-fg-subtle hover:text-fg pointer-coarse:size-11"
      >
        <ArrowDownIcon />
      </Button>
      <MoreMenu
        label={`More for ${item.label}`}
        quiet
        onCloseAutoFocus={(event) => {
          // Rename focuses its field instead.
          if (renaming) event.preventDefault();
        }}
      >
        {canEdit ? (
          <DropdownMenuItem onSelect={() => setRenaming(true)}>Rename</DropdownMenuItem>
        ) : null}
        {canEdit && (item.type === "app" || item.type === "link" || item.type === "group") ? (
          <IconMenu
            value={item.icon}
            onSelect={(icon) => onChange([{ op: "update", itemId: item.id, icon }])}
          />
        ) : null}
        {canEdit && item.type === "live_list" ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>Show</DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="min-w-28">
              {[3, 5, 10, 20].map((size) => (
                <DropdownMenuItem
                  key={size}
                  onSelect={() => onChange([{ op: "update", itemId: item.id, limit: size }])}
                >
                  <span className="flex-1">{size} apps</span>
                  <DropdownMenuCheck checked={item.limit === size} />
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        {canEdit && item.type !== "group" ? (
          <MoveToGroupMenu
            groups={groups}
            current={parentId}
            onSelect={(groupId) => onChange([{ op: "move", itemId: item.id, groupId }])}
          />
        ) : null}
        <DropdownMenuItem
          variant={fromWorkspace ? "default" : "destructive"}
          onSelect={() => onChange([{ op: "remove", itemId: item.id }])}
        >
          {fromWorkspace ? "Hide" : "Remove"}
        </DropdownMenuItem>
      </MoreMenu>
    </div>
  );
}

function ItemRows({
  items,
  scope,
  workspaceId,
  layout,
  onChange,
}: {
  items: ResolvedSidebarItem[];
  scope: Scope;
  workspaceId: string;
  /** Names the apps' own icons. */
  layout: SidebarLayoutResponse;
  onChange: (changes: SidebarLayoutChange[]) => void;
}) {
  const rows: ReactNode[] = [];
  const topIds = items.map((item) => item.id);
  const groups = items.flatMap((item) =>
    item.type === "group" ? [{ id: item.id, label: item.label }] : [],
  );
  items.forEach((item) => {
    rows.push(
      <ItemRow
        key={item.id}
        item={item}
        siblings={topIds}
        parentId={null}
        groups={groups}
        scope={scope}
        workspaceId={workspaceId}
        layout={layout}
        onChange={onChange}
      />,
    );
    if (item.type === "group") {
      const childIds = item.items.map((child) => child.id);
      item.items.forEach((child) =>
        rows.push(
          <ItemRow
            key={child.id}
            item={child}
            siblings={childIds}
            parentId={item.id}
            groups={groups}
            indent
            scope={scope}
            workspaceId={workspaceId}
            layout={layout}
            onChange={onChange}
          />,
        ),
      );
    }
  });
  return <>{rows}</>;
}

function useAppOptions(workspaceId: string, query: string) {
  const { client } = useAppContext();
  const [options, setOptions] = useState<{ value: string; label: string }[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    const timer = window.setTimeout(() => {
      void client
        .listArtifactCatalog(workspaceId, {
          kind: "site",
          status: "active",
          sort: "updated",
          limit: 50,
          ...(query.trim() ? { q: query.trim() } : {}),
          signal: abort.signal,
        })
        .then((page) =>
          setOptions(page.items.map((item) => ({ value: item.id, label: item.title }))),
        )
        .catch(() => undefined)
        .finally(() => {
          if (!abort.signal.aborted) setLoading(false);
        });
    }, 150);
    return () => {
      abort.abort();
      window.clearTimeout(timer);
    };
  }, [client, query, workspaceId]);
  return { options, loading };
}

/** The pages the chosen app's current version links to, for the Page picker. */
function useAppPages(workspaceId: string, appId: string | null) {
  const { client } = useAppContext();
  const [pages, setPages] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    setPages([]);
    if (!appId) return;
    const abort = new AbortController();
    setLoading(true);
    void client
      .getWorkspaceArtifactCurrent(workspaceId, appId, { signal: abort.signal })
      .then(({ artifact }) => {
        const versionId = artifact.currentVersion?.id;
        return versionId
          ? client.getWorkspaceArtifactHtml(workspaceId, appId, {
              versionId,
              signal: abort.signal,
            })
          : "";
      })
      .then((html) => {
        if (!abort.signal.aborted) setPages(appPagePaths(html));
      })
      // The list is a convenience; typing a page still works without it.
      .catch(() => undefined)
      .finally(() => {
        if (!abort.signal.aborted) setLoading(false);
      });
    return () => abort.abort();
  }, [appId, client, workspaceId]);
  return { pages, loading };
}

const HOME_PAGE = "/";

/** One control for an app's page: its known pages, or any typed path. Home is the app's start. */
function AppPagePicker({
  pages,
  loading,
  value,
  onChange,
  disabled,
}: {
  pages: string[];
  loading: boolean;
  value: string;
  onChange: (path: string) => void;
  disabled: boolean;
}) {
  const [query, setQuery] = useState("");
  const typed = typedPagePath(query);
  const listed = new Set([HOME_PAGE, ...pages]);
  const extra = [value, typed].filter(
    (path): path is string => !!path && !listed.has(path) && path !== HOME_PAGE,
  );
  const options = [
    { value: HOME_PAGE, label: "Home", meta: HOME_PAGE },
    ...[...pages, ...new Set(extra)].map((path) => ({ value: path, label: path })),
  ];
  return (
    <SelectMenu
      variant="combobox"
      options={options}
      value={value || HOME_PAGE}
      onValueChange={(next) => onChange(next === HOME_PAGE ? "" : next)}
      searchPlaceholder="Search or type a page"
      onSearchChange={setQuery}
      searching={loading}
      disabled={disabled}
      emptyMessage="Type a page, such as /releases"
    />
  );
}

/** The agents this person can see, to link one. */
function useAgentOptions(workspaceId: string, enabled: boolean) {
  const { client } = useAppContext();
  const [options, setOptions] = useState<{ value: string; label: string; leading: ReactNode }[]>(
    [],
  );
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setLoading(true);
    setError(null);
    void client
      .listAgents(workspaceId)
      .then((agents) => {
        if (!current) return;
        setOptions(
          agents.map((agent) => ({
            value: agent.id,
            label: agent.name,
            leading: (
              <SessionAvatar
                avatar={agent.avatar ?? agentInitialsAvatar(agent.name, agent.id)}
                name={agent.name}
                workspaceId={workspaceId}
                seed={agent.id}
              />
            ),
          })),
        );
      })
      .catch((caught: unknown) => {
        if (current) setError(userErrorText(caught));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [attempt, client, enabled, workspaceId]);
  return { options, loading, error, retry: () => setAttempt((value) => value + 1) };
}

export function AddForm({
  kind,
  workspaceId,
  groups,
  onAdd,
  onCancel,
}: {
  kind: AddKind;
  workspaceId: string;
  groups: { value: string; label: string }[];
  onAdd: (item: NewSidebarItem, groupId: string | undefined) => Promise<void>;
  onCancel: () => void;
}) {
  const [appQuery, setAppQuery] = useState("");
  const apps = useAppOptions(workspaceId, appQuery);
  const agents = useAgentOptions(workspaceId, kind === "agent");
  const [appId, setAppId] = useState<string | null>(null);
  const appPages = useAppPages(workspaceId, kind === "app" ? appId : null);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [path, setPath] = useState("");
  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("https://");
  const [list, setList] = useState<SidebarLiveListKind>("recent_apps");
  const [group, setGroup] = useState(TOP_LEVEL);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const pathError =
    submitted && path.trim() && !isSidebarAppPath(path.trim())
      ? "Start with / (for example /releases)"
      : undefined;
  const urlError =
    submitted && !isSidebarExternalUrl(url.trim()) ? "Use an https:// address" : undefined;
  const labelError =
    submitted && (kind === "link" || kind === "group") && !label.trim() ? "Add a name" : undefined;
  const appError = submitted && kind === "app" && !appId ? "Choose an app" : undefined;
  const agentError = submitted && kind === "agent" && !agentId ? "Choose an agent" : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setSubmitted(true);
    const name = label.trim();
    let item: NewSidebarItem | null = null;
    if (kind === "app" && appId && (!path.trim() || isSidebarAppPath(path.trim())))
      item = {
        type: "app",
        appId,
        ...(path.trim() ? { path: path.trim() } : {}),
        ...(name ? { label: name } : {}),
      };
    else if (kind === "agent" && agentId)
      item = { type: "agent", agentId, ...(name ? { label: name } : {}) };
    else if (kind === "link" && name && isSidebarExternalUrl(url.trim()))
      item = { type: "link", url: url.trim(), label: name };
    else if (kind === "group" && name) item = { type: "group", label: name };
    else if (kind === "live_list")
      item = { type: "live_list", list, ...(name ? { label: name } : {}) };
    if (!item) return;
    setSaving(true);
    void onAdd(item, kind === "group" || group === TOP_LEVEL ? undefined : group).finally(() =>
      setSaving(false),
    );
  };
  return (
    <form
      onSubmit={submit}
      className="grid max-w-[32rem] gap-4 py-2"
      aria-label={`Add ${ADD_LABELS[kind].toLowerCase()}`}
    >
      {kind === "app" ? (
        <>
          <Field label="App" error={appError}>
            <SelectMenu
              variant="combobox"
              options={apps.options}
              value={appId}
              onValueChange={(next) => {
                setAppId(next);
                setPath("");
              }}
              placeholder="Choose an app"
              searchPlaceholder="Search apps"
              onSearchChange={setAppQuery}
              filterLocally={false}
              searching={apps.loading}
              emptyMessage="No apps found"
            />
          </Field>
          <Field label="Page" optional error={pathError}>
            <AppPagePicker
              pages={appPages.pages}
              loading={appPages.loading}
              value={path}
              onChange={setPath}
              disabled={!appId}
            />
          </Field>
        </>
      ) : null}
      {kind === "agent" ? (
        <Field
          label="Agent"
          error={
            agents.error ? (
              <>
                {`Couldn't load agents. ${agents.error} `}
                <button type="button" className="og-link" onClick={agents.retry}>
                  Try again
                </button>
              </>
            ) : (
              agentError
            )
          }
        >
          <SelectMenu
            variant="combobox"
            options={agents.options}
            value={agentId}
            onValueChange={setAgentId}
            placeholder="Choose an agent"
            searchPlaceholder="Search agents"
            searching={agents.loading}
            emptyMessage={agents.error ? "Couldn't load agents" : "No agents found"}
          />
        </Field>
      ) : null}
      {kind === "link" ? (
        <Field label="Address" error={urlError}>
          <TextInput
            type="url"
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            inputMode="url"
          />
        </Field>
      ) : null}
      {kind === "live_list" ? (
        <Field label="Shows">
          <SelectMenu options={LIST_OPTIONS} value={list} onValueChange={setList} />
        </Field>
      ) : null}
      <Field
        label="Name"
        optional={kind === "app" || kind === "agent" || kind === "live_list"}
        error={labelError}
      >
        <TextInput
          value={label}
          onChange={(event) => setLabel(event.target.value)}
          maxLength={80}
        />
      </Field>
      {kind !== "group" && groups.length > 0 ? (
        <Field label="Group">
          <SelectMenu
            options={[{ value: TOP_LEVEL, label: "None" }, ...groups]}
            value={group}
            onValueChange={setGroup}
          />
        </Field>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={saving}>
          Add {ADD_LABELS[kind].toLowerCase()}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

const NAV_ENTRY_LABELS: Record<SidebarNavEntry, string> = {
  inbox: "Inbox",
  capabilities: "Capabilities",
  knowledge: "Knowledge",
  automations: "Automations",
  agents: "Agents",
  meetings: "Meetings",
  artifacts: "Artifacts",
  apps: "Apps",
  // Retired: kept only so a saved choice stays valid; not offered below.
  get_started: "Get started",
};

/**
 * The page's More, for the scope shown: chats grouped under their app in the
 * Sessions list, which built-in menu entries show, and Reset for your own.
 */
function PageMoreMenu({
  options,
  onChange,
  onShowEntry,
  onReset,
}: {
  options: { appsPlacement: SidebarAppsPlacement; hiddenNavEntries: string[] };
  onChange: (changes: SidebarLayoutChange[]) => void;
  /** Show or hide a menu entry, from the hidden entries saved when the change saves. */
  onShowEntry: (entry: SidebarNavEntry, show: boolean) => void;
  onReset: (() => void) | null;
}) {
  const hidden = new Set(options.hiddenNavEntries);
  // Neither rail has an entry for Get started, or a standing one for Meetings
  // (one of the Apps in the full console, pinned from its card there; left out
  // of the simplified interface). Automations is a tab of Capabilities in the
  // full console (`automationsUnderCapabilities` in the rail's
  // workspace-nav-data).
  const automationsTab = !useSimplifiedInterface().simplified;
  const listed = SIDEBAR_NAV_ENTRIES.filter(
    (entry) =>
      entry !== "get_started" &&
      entry !== "meetings" &&
      !(automationsTab && entry === "automations"),
  );
  return (
    <MoreMenu label="More sidebar options">
      <AppsPlacementSubmenu
        value={options.appsPlacement}
        onChange={(appsPlacement) => onChange([appsPlacementChange(appsPlacement)])}
      />
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>Menu entries</DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-40">
          {listed.map((entry) => (
            <DropdownMenuCheckboxItem
              key={entry}
              checked={!hidden.has(entry)}
              onSelect={(event) => {
                event.preventDefault();
                onShowEntry(entry, hidden.has(entry));
              }}
            >
              {NAV_ENTRY_LABELS[entry]}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {onReset ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onReset}>Reset to workspace default</DropdownMenuItem>
        </>
      ) : null}
    </MoreMenu>
  );
}

export function SidebarCustomizeRoute({ workspaceId }: { workspaceId: string }) {
  const router = useRouter();
  const { layout, failed, updateFrom, reload } = useSidebarLayout(workspaceId);
  const [scope, setScope] = useState<Scope>("personal");
  const [adding, setAdding] = useState<AddKind | null>(null);
  const [confirmingReset, setConfirmingReset] = useState(false);
  const canEditWorkspace = layout?.workspace.canEdit === true;
  const personalAvailable = layout?.personal.available !== false;
  const effectiveScope: Scope =
    scope === "workspace" && canEditWorkspace
      ? "workspace"
      : personalAvailable
        ? "personal"
        : "workspace";
  const items = useMemo(
    () => (effectiveScope === "workspace" ? layout?.workspace.items : layout?.items) ?? [],
    [effectiveScope, layout],
  );
  const groups = items
    .filter((item) => item.type === "group")
    .map((item) => ({ value: item.id, label: item.label }));
  // Every change here waits its turn behind the sidebar's other edits (the
  // rail's moves, Remove from sidebar, the Meetings switch), so one saved
  // earlier can't land after it and undo it: a Reset stays a reset.
  const change = async (changes: SidebarLayoutChange[], target: Scope = effectiveScope) => {
    try {
      await updateFrom(() => ({ scope: target, changes }));
    } catch (error) {
      toast.error("Couldn't change the sidebar", {
        description: userErrorText(error),
      });
      throw error;
    }
  };
  const onChange = (changes: SidebarLayoutChange[]) => void change(changes).catch(() => undefined);
  // In the queue the rail's moves, Remove from sidebar and the Apps page's
  // Meetings switch share, built on the hidden entries saved by then, so a
  // Meetings pin saved in between isn't undone.
  const onShowEntry = (entry: SidebarNavEntry, show: boolean) => {
    const target = effectiveScope;
    void updateFrom((_options, latest) => {
      const saved = readResolvedSidebarOptions(
        (target === "workspace" ? latest?.workspace.options : latest?.options) ?? null,
      ).hiddenNavEntries;
      return {
        scope: target,
        changes: [{ op: "options", hiddenNavEntries: hiddenNavEntriesWith(saved, entry, show) }],
      };
    }).catch((error: unknown) =>
      toast.error("Couldn't change the sidebar", { description: userErrorText(error) }),
    );
  };
  const addMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" disabled={!layout || (!personalAvailable && !canEditWorkspace)}>
          <PlusIcon />
          Add
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-40">
        {(Object.keys(ADD_LABELS) as AddKind[]).map((kind) => (
          <DropdownMenuItem key={kind} onSelect={() => setAdding(kind)}>
            {ADD_LABELS[kind]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  return (
    <ContentPage width="standard">
      <PageHeader
        title="Sidebar"
        description={
          effectiveScope === "workspace"
            ? "What everyone in this workspace starts with."
            : "Links and groups above your chats."
        }
        actions={
          <div className="flex items-center gap-2">
            {addMenu}
            {layout && (effectiveScope === "workspace" || personalAvailable) ? (
              <PageMoreMenu
                options={
                  effectiveScope === "workspace"
                    ? readResolvedSidebarOptions(layout.workspace.options)
                    : readResolvedSidebarOptions(layout.options)
                }
                onChange={onChange}
                onShowEntry={onShowEntry}
                onReset={
                  effectiveScope === "personal" && layout.personal.customized
                    ? () => setConfirmingReset(true)
                    : null
                }
              />
            ) : null}
          </div>
        }
      />
      {canEditWorkspace && personalAvailable ? (
        <SegmentedControl
          aria-label="Whose sidebar"
          options={[
            { value: "personal", label: "Yours" },
            { value: "workspace", label: "Workspace default" },
          ]}
          value={effectiveScope}
          onValueChange={(next) => {
            setScope(next);
            setAdding(null);
          }}
          className="mb-6 self-start"
        />
      ) : null}
      <div className="grid gap-8">
        {adding ? (
          <AddForm
            key={`${effectiveScope}:${adding}`}
            kind={adding}
            workspaceId={workspaceId}
            groups={groups}
            onCancel={() => setAdding(null)}
            onAdd={async (item, groupId) => {
              await change([{ op: "add", item, ...(groupId ? { groupId } : {}) }]);
              setAdding(null);
            }}
          />
        ) : null}
        {layout ? (
          items.length ? (
            <Section variant="group" aria-label="Sidebar items">
              <ItemRows
                items={items}
                scope={effectiveScope}
                workspaceId={workspaceId}
                layout={layout}
                onChange={onChange}
              />
            </Section>
          ) : (
            <p className="text-sm text-fg-muted">
              Nothing here yet. Add an app, an agent, a link or a group.
            </p>
          )
        ) : failed ? (
          <p className="text-sm text-fg-muted">
            {"Couldn't load the sidebar. "}
            <RetryLink onRetry={reload} />
          </p>
        ) : null}
        {effectiveScope === "personal" && layout && layout.hidden.length > 0 ? (
          <Section title="Hidden" variant="group">
            {layout.hidden.map(({ item }) => (
              <div key={item.id} className="flex min-h-12 items-center gap-3 py-2">
                {itemIcon(item, (path) => pathHasAppPage(router, path), workspaceId, layout)}
                <div className="min-w-0 flex-1 truncate text-sm font-medium text-fg">
                  {item.label}
                </div>
                <RowButton onClick={() => onChange([{ op: "show", itemId: item.id }])}>
                  Show
                </RowButton>
              </div>
            ))}
          </Section>
        ) : null}
      </div>
      <ConfirmDialog
        open={confirmingReset}
        onOpenChange={setConfirmingReset}
        title="Reset your sidebar?"
        description="Your own links, groups and changes are removed and you see the workspace default."
        confirmLabel="Reset"
        cancelAutoFocus
        onConfirm={() =>
          // Reset only ever clears your own changes, never the workspace default.
          change([{ op: "reset" }], "personal").then(
            () => true,
            () => false,
          )
        }
      />
    </ContentPage>
  );
}
