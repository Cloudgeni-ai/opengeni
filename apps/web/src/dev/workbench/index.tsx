// DEV-only preview of the session workbench: the production rail navigation,
// chat header, conversation, composer and side dock, fed by fixtures. Used to
// compare workbench proposals before anything ships.
// Open: http://127.0.0.1:3000/dev/workbench?scene=chat&theme=light
//   scene = chat | tools | tool
//   theme = light | dark
import {
  DiffView,
  MessageTimeline,
  WorkspaceDock,
  type WorkspaceTab,
} from "@opengeni/react";
import { enableWorkbench } from "@opengeni/react/workbench";
// oxlint-disable-next-line import/default
import DiffsWorker from "@pierre/diffs/worker/worker.js?worker";
import { AppContext } from "@opengeni/react/app/app-context";
import { RailProvider } from "@opengeni/react/app/components/rail/rail-context";
import { RailSurface, ShellRail, RailBrandRow, RailBrandMark } from "@opengeni/react/app/components/rail/rail-surface";
import { PrimaryNav, SessionShellSlotsProvider } from "@opengeni/react/app/components/rail/rail-sections";
import { SessionHeader } from "@opengeni/react/app/components/rail/session-header";
import { ChatDetailsPanel } from "@opengeni/react/app/components/session/chat-details-panel";
import { Button } from "@opengeni/react/ui/button";
import { TooltipProvider } from "@opengeni/react/ui/tooltip";
import { labScenarios } from "@opengeni/react/testing";
import { cn } from "@opengeni/react/app/lib/utils";
import {
  GaugeIcon,
  GitBranchIcon,
  LibraryIcon,
  ListIcon,
  PlugIcon,
  ScrollTextIcon,
  ChevronDownIcon,
  FilesIcon,
  GitCompareArrowsIcon,
  GlobeIcon,
  MenuIcon,
  MonitorIcon,
  PanelsTopLeftIcon,
  SquareTerminalIcon,
  UsersIcon,
} from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";

import { PrimaryNavExtras } from "@/components/rail/primary-nav";
import { idleComposer } from "@/dev/composer-chrome-fixtures";
import {
  PreviewComposer,
  previewAttachments,
  previewSession,
  usePreviewTheme,
} from "@/routes/composer-stack/preview-fixtures";

import { WB_TITLE, WB_WORKSPACE_ID, changesFixture, railChats, workbenchAppContext } from "./fixtures";

// As the session route does: diffs highlight in a worker.
enableWorkbench({ diffsWorker: () => new DiffsWorker() });

export type WorkbenchScene = "chat" | "tools" | "tool";

export function workbenchSearch() {
  const params = new URLSearchParams(window.location.search);
  const scene = params.get("scene") ?? "chat";
  return {
    scene: scene as WorkbenchScene | string,
    tool: params.get("tool") ?? "changes",
    phone: window.innerWidth < 1024,
  };
}

export function WorkbenchPreviewRoute() {
  usePreviewTheme();
  const { scene } = workbenchSearch();
  return (
    <AppContext.Provider value={workbenchAppContext as never}>
      <RailProvider workspaceId={WB_WORKSPACE_ID}>
        <TooltipProvider delayDuration={300}>
          <WorkbenchFrame scene={scene} />
        </TooltipProvider>
      </RailProvider>
    </AppContext.Provider>
  );
}

/** The web shell: the rail beside the canvas. Phones show only the canvas. */
export function WorkbenchFrame({ scene, canvas }: { scene: string; canvas?: ReactNode }) {
  const { phone } = workbenchSearch();
  return (
    <div className="flex h-dvh w-full overflow-hidden bg-bg text-fg" data-workbench-scene={scene}>
      {phone ? null : <WorkbenchRail />}
      <div data-canvas className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {canvas ?? <SessionWorkbench scene={scene} />}
      </div>
    </div>
  );
}

export function WorkbenchRail({ selectedId = "c1" }: { selectedId?: string }) {
  return (
    <ShellRail as="nav" aria-label="Primary" style={{ width: 244 }}>
      <RailSurface>
        <div className="flex shrink-0 flex-col gap-3 pt-3">
          <RailBrandRow className="justify-between">
            <span className="flex h-8 items-center gap-2 px-1.5 text-fg">
              <RailBrandMark />
            </span>
          </RailBrandRow>
          <div className="mx-2 flex items-center gap-2 rounded-[10px] border border-border bg-surface px-2.5 py-2">
            <span className="flex size-7 items-center justify-center rounded-[8px] bg-surface-2 text-fg-muted">
              <UsersIcon className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-fg">Platform team</span>
              <span className="block truncate text-2xs text-fg-muted">Workspace · 8 people</span>
            </span>
            <ChevronDownIcon className="size-4 text-fg-subtle" />
          </div>
        </div>
        <SessionShellSlotsProvider
          slots={{ primaryNav: <PrimaryNavExtras />, primaryNavPlacesNewSession: true }}
        >
          <PrimaryNav />
        </SessionShellSlotsProvider>
        <div className="mt-5 px-2">
          <p className="px-2 pb-1 text-xs font-medium text-fg-muted">Sessions</p>
          <ul className="grid grid-cols-1 gap-0.5">
            {railChats.map((chat) => (
              <li key={chat.id} data-rail-chat={chat.id} className="min-w-0">
                <span
                  className={cn(
                    "flex h-8 items-center gap-2 rounded-[10px] px-2 text-sm text-fg-label",
                    chat.id === selectedId ? "bg-selection text-fg" : "hover:bg-hover",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{chat.title}</span>
                  <span className="shrink-0 text-2xs text-fg-subtle">{chat.time}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </RailSurface>
    </ShellRail>
  );
}

/** The header as the session shell mounts it, with the production slots' look. */
export function WorkbenchHeader({
  panelOpen,
  onTogglePanel,
  title = WB_TITLE,
}: {
  panelOpen: boolean;
  onTogglePanel: () => void;
  title?: string;
}) {
  const { phone } = workbenchSearch();
  const session = useMemo(
    () =>
      ({
        ...previewSession("idle"),
        title,
        titleSource: "user",
        workspaceId: WB_WORKSPACE_ID,
        model: "opper/aws/claude-opus-5-5",
        reasoningEffort: "high",
        latencyMode: "standard",
        status: "idle",
        pinned: false,
      }) as never,
    [title],
  );
  return (
    <SessionHeader
      session={session}
      ancestors={[]}
      connectionState="live"
      status="idle"
      keyAuthRequired={false}
      onForgetAccessKey={() => undefined}
      inspectorOpen={panelOpen}
      onToggleInspector={onTogglePanel}
      onRename={async () => null}
      onPin={async () => null}
      repliesMute={null}
      leading={
        phone ? (
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Open navigation" className="size-11">
            <MenuIcon className="size-4" />
          </Button>
        ) : undefined
      }
      accessSlot={<WorkbenchAccessChip />}
      sandboxSlot={<WorkbenchMachineChip />}
      lastStartedModel="opper/aws/claude-opus-5-5"
      lastStartedReasoningEffort="high"
      lastStartedLatencyMode="standard"
      modelLabel="Opus 5.5"
      billingClass="opengeni_credits"
    />
  );
}

/** The look of the production access control ("Workspace" chip). */
function WorkbenchAccessChip() {
  return (
    <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 rounded-full px-2.5 text-xs">
      <UsersIcon className="size-3.5" />
      Workspace
      <ChevronDownIcon className="size-3.5 text-fg-subtle" />
    </Button>
  );
}

/** The look of the production machine control ("Cloud sandbox"). */
function WorkbenchMachineChip() {
  return (
    <Button type="button" variant="ghost" size="sm" className="h-7 gap-1.5 px-2 text-xs text-fg-muted">
      <MonitorIcon className="size-3.5" />
      Cloud sandbox
    </Button>
  );
}

/** The conversation column the session route renders beside the dock. */
export function WorkbenchConversation({ compact = false }: { compact?: boolean }) {
  const session = useMemo(() => previewSession("idle"), []);
  const composer = useMemo(() => idleComposer({ working: false }), []);
  const attachments = useMemo(() => previewAttachments(false), []);
  const events = useMemo(() => labScenarios().find((entry) => entry.id === "long")!.events, []);
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="min-h-0 min-w-0 flex-1">
        <MessageTimeline className="h-full" events={events} status="idle" turnSummary={{ rolling: true }} />
      </div>
      <div className={cn("shrink-0 pb-4", compact ? "px-3" : "px-4 sm:px-6")}>
        <div className="mx-auto w-full max-w-3xl">
          <PreviewComposer composer={composer} session={session} attachments={attachments} running={false} />
        </div>
      </div>
    </div>
  );
}

function placeholderPanel(label: string) {
  return <div className="p-4 text-sm text-fg-muted">{label}</div>;
}

/** The session's dock tabs as the session route builds them (contents simplified). */
function WorkbenchDetails() {
  return (
    <ChatDetailsPanel
      environment={[
        { id: "machine", icon: <MonitorIcon />, label: "Cloud sandbox", detail: "Running", onOpen: () => undefined },
        { id: "repo", icon: <GitBranchIcon />, label: "Cloudgeni-ai/opengeni", detail: "fix/checkout-index" },
        { id: "instructions", icon: <ScrollTextIcon />, label: "Instructions", detail: "2 active", onOpen: () => undefined },
        { id: "knowledge", icon: <LibraryIcon />, label: "Knowledge", detail: "Automatic", onOpen: () => undefined },
        {
          id: "connections",
          icon: <PlugIcon />,
          label: "Connections",
          detail: "1 to reconnect",
          attention: true,
          onOpen: () => undefined,
        },
      ]}
      usage={{ id: "usage", icon: <GaugeIcon />, label: "Usage limit", detail: "$4.20 of $20", onOpen: () => undefined }}
      context={{
        usedTokens: 68_400,
        windowTokens: 200_000,
        parts: [
          { id: "messages", label: "Messages", tokens: 31_200 },
          { id: "tools", label: "Tools", tokens: 18_600 },
          { id: "instructions", label: "Instructions", tokens: 9_800 },
          { id: "skills", label: "Skills", tokens: 5_100 },
          { id: "knowledge", label: "Knowledge", tokens: 3_700 },
        ],
        compactNote: "Compacts automatically near the limit",
        onInspect: () => undefined,
      }}
    />
  );
}

export function workbenchTabs(): WorkspaceTab[] {
  return [
    {
      id: "details",
      label: "Details",
      icon: <ListIcon />,
      optional: true,
      content: <WorkbenchDetails />,
    },
    {
      id: "changes",
      label: "Changes",
      icon: <GitCompareArrowsIcon />,
      optional: true,
      content: <DiffView diff={changesFixture} className="h-full overflow-auto" />,
    },
    { id: "files", label: "Files", icon: <FilesIcon />, optional: true, content: placeholderPanel("Files") },
    {
      id: "terminal",
      label: "Terminal",
      icon: <SquareTerminalIcon />,
      optional: true,
      content: placeholderPanel("Terminal"),
    },
    { id: "browser", label: "Browser", icon: <GlobeIcon />, optional: true, content: placeholderPanel("Browser") },
    { id: "desktop", label: "Desktop", icon: <MonitorIcon />, optional: true, content: placeholderPanel("Desktop") },
    {
      id: "artifacts",
      label: "Artifacts",
      icon: <PanelsTopLeftIcon />,
      optional: true,
      inMenu: true,
      content: placeholderPanel("Artifacts"),
    },
  ];
}

function SessionWorkbench({ scene }: { scene: string }) {
  const { tool } = workbenchSearch();
  const [collapsed, setCollapsed] = useState(scene === "chat");
  const [active, setActive] = useState<string | undefined>(scene === "tool" ? tool : undefined);
  const tabs = useMemo(workbenchTabs, []);
  return (
    <>
      <WorkbenchHeader panelOpen={!collapsed} onTogglePanel={() => setCollapsed((value) => !value)} />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        <WorkspaceDock
          primary={<WorkbenchConversation />}
          tabs={tabs}
          activeTab={active}
          onActiveTabChange={setActive}
          collapsed={collapsed}
          onCollapsedChange={setCollapsed}
          showCollapseControl
          landing={active === undefined}
          onStripEmptied={() => setActive(undefined)}
          tabScope="workbench-preview"
          defaultSize={38}
        />
      </div>
    </>
  );
}
