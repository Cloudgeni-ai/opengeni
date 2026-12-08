// DEV-only side-by-side preview (`/dev/workbench?scene=split…|app…`): two
// chats beside each other, "Open to the side" from the rail, the drop zone
// while a chat is dragged, and an app with any chosen chat beside it. The
// chats are the production header, conversation and composer.
//   scene = split | split-menu | split-drag | app | app-picker
import { RowActionsMenu } from "@opengeni/react/app/components/rail/session-list";
import { OpenToSideProvider } from "@opengeni/react/app/lib/side-by-side";
import { cn } from "@opengeni/react/app/lib/utils";
import { Button } from "@opengeni/react/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@opengeni/react/ui/dropdown-menu";
import {
  ArrowLeftRightIcon,
  CheckIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  Columns2Icon,
  MaximizeIcon,
  PlusIcon,
  XIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";

import { WB_WORKSPACE_ID, railChats } from "./fixtures";
import { WorkbenchConversation, WorkbenchHeader, WorkbenchRail, workbenchSearch } from "./index";

type ChatRef = { id: string; title: string; scenario: string };

const CHATS: Record<string, ChatRef> = {
  c1: { id: "c1", title: railChats[0].title, scenario: "long" },
  c2: { id: "c2", title: railChats[1].title, scenario: "media" },
  app: { id: "app", title: "Ask about Agent work", scenario: "answer" },
};

export function SideBySidePreview({ scene }: { scene: string }) {
  const { phone } = workbenchSearch();
  const app = scene.startsWith("app");
  const [side, setSide] = useState<ChatRef | null>(
    scene === "split" ? CHATS.c2! : app ? CHATS.c1! : null,
  );
  const [swapped, setSwapped] = useState(false);
  const main: ReactNode = app ? <AgentWorkApp /> : <ChatPane chat={CHATS.c1!} />;
  const beside = side ? (
    <ChatPane
      chat={side}
      side
      onSwap={() => setSwapped((value) => !value)}
      onClose={() => setSide(null)}
      picker={<ChatPicker current={side} onPick={setSide} open={scene === "app-picker"} />}
    />
  ) : null;
  return (
    <OpenToSideProvider value={phone ? null : () => setSide(CHATS.c2!)}>
      <div className="flex h-dvh w-full overflow-hidden bg-bg text-fg" data-workbench-scene={scene}>
        {phone ? null : (
          <WorkbenchRail
            selectedId={app ? "" : "c1"}
            rowExtra={(id) =>
              scene === "split-menu" && id === "c2" ? (
                <span className="[&_[data-session-actions]]:!inline-flex [&_[data-session-actions]]:size-7 [&_[data-session-actions]]:bg-transparent">
                  <RowActionsMenu
                    session={railSession("c2")}
                    onRename={() => undefined}
                    onPin={async () => null}
                    channels={[]}
                    onMoveToChannel={async () => undefined}
                    onUpdateAttention={async () => undefined}
                    onArchive={async () => undefined}
                    onRequestDelete={() => undefined}
                  />
                </span>
              ) : null
            }
          />
        )}
        <div data-canvas className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {app ? <AppBar /> : null}
          {/* Phones keep one pane: the chat opened last fills the screen. */}
          {beside && !phone ? (
            <Group orientation="horizontal" className="min-h-0 flex-1">
              <Panel id={swapped ? "side" : "main"} minSize="25%" className="min-h-0 min-w-0">
                {swapped ? beside : main}
              </Panel>
              <Separator className="group relative z-10 w-1.5 shrink-0 outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-og-accent">
                <span className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-og-border transition-colors group-hover:bg-og-accent group-data-[separator-state=dragging]:bg-og-accent" />
              </Separator>
              <Panel
                id={swapped ? "main" : "side"}
                defaultSize={app ? "34%" : "50%"}
                minSize="25%"
                className="min-h-0 min-w-0"
              >
                {swapped ? main : beside}
              </Panel>
            </Group>
          ) : (
            <div className="min-h-0 flex-1">{phone && app ? beside : main}</div>
          )}
          {scene === "split-drag" ? (
            <>
              <DropZone />
              <DragGhost title={CHATS.c2!.title} />
            </>
          ) : null}
        </div>
      </div>
    </OpenToSideProvider>
  );
}

function railSession(id: "c2") {
  return {
    id,
    workspaceId: WB_WORKSPACE_ID,
    title: CHATS[id]!.title,
    titleSource: "user",
    parentSessionId: null,
    rootSessionId: id,
    archived: false,
    pinned: false,
    unread: false,
    activelyWorking: false,
    channelId: null,
  } as never;
}

/** One chat in a pane: the production header and conversation. */
function ChatPane({
  chat,
  side = false,
  onSwap,
  onClose,
  picker,
}: {
  chat: ChatRef;
  side?: boolean;
  onSwap?: () => void;
  onClose?: () => void;
  picker?: ReactNode;
}) {
  const [panelOpen, setPanelOpen] = useState(false);
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col" data-pane={side ? "side" : "main"}>
      <WorkbenchHeader
        title={chat.title}
        panelOpen={panelOpen}
        // The side pane has no session panel of its own, as beside an app today.
        onTogglePanel={side ? undefined : () => setPanelOpen((value) => !value)}
        hamburger={!side}
        paneMenu={
          side ? (
            <>
              <DropdownMenuItem onSelect={onSwap}>
                <ArrowLeftRightIcon />
                Swap sides
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => undefined}>
                <MaximizeIcon />
                Open alone
              </DropdownMenuItem>
            </>
          ) : undefined
        }
        paneControls={
          side ? (
            <>
              {picker}
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label="Close side chat"
                title="Close"
                onClick={onClose}
              >
                <XIcon className="size-4" />
              </Button>
            </>
          ) : undefined
        }
      />
      <div className="min-h-0 flex-1">
        <WorkbenchConversation compact={side} scenario={chat.scenario} />
      </div>
    </div>
  );
}

/** Any chat for the side: this app's chats, recent chats, or a new one. */
function ChatPicker({
  current,
  onPick,
  open,
}: {
  current: ChatRef;
  onPick: (chat: ChatRef) => void;
  open: boolean;
}) {
  const pick = (chat: ChatRef) => (
    <DropdownMenuItem key={chat.id} onSelect={() => onPick(chat)}>
      <span className="min-w-0 flex-1 truncate">{chat.title}</span>
      {chat.id === current.id ? <CheckIcon className="ml-auto" /> : null}
    </DropdownMenuItem>
  );
  return (
    <DropdownMenu defaultOpen={open} modal={false}>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Choose the chat beside"
          title="Choose chat"
          data-side-chat-picker=""
        >
          <ChevronsUpDownIcon className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel>This app</DropdownMenuLabel>
        {pick(CHATS.app!)}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Recent</DropdownMenuLabel>
        {pick(CHATS.c1!)}
        {pick(CHATS.c2!)}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => undefined}>
          <PlusIcon />
          New chat
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Where a dragged chat lands: the canvas's right half. */
function DropZone() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute bottom-3 right-3 top-17 flex w-[calc(50%-1.5rem)] items-center justify-center rounded-[14px] border border-og-accent/60 bg-og-accent/8 motion-safe:animate-in motion-safe:fade-in-0"
    >
      <span className="inline-flex items-center gap-2 rounded-full border border-border bg-surface px-3 py-1.5 text-sm font-medium text-fg shadow-sm">
        <Columns2Icon className="size-4 text-og-accent" />
        Open to the side
      </span>
    </div>
  );
}

function DragGhost({ title }: { title: string }) {
  return (
    <span
      aria-hidden
      className="pointer-events-none absolute left-[44%] top-[38%] z-50 flex h-8 w-56 rotate-[-2deg] items-center rounded-[10px] border border-border bg-surface px-2 text-sm text-fg shadow-lg"
    >
      <span className="truncate">{title}</span>
    </span>
  );
}

/** The app view's top bar, as the Site view shows it. */
function AppBar() {
  return (
    <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-border px-4 text-sm">
      <span className="text-fg-muted">Apps</span>
      <ChevronRightIcon className="size-3.5 text-fg-subtle" />
      <span className="font-medium text-fg">Agent work</span>
    </div>
  );
}

const APP_CARDS = [
  ["Engineer", "Rotate production's auth secrets exposed to staging", "Waiting for you"],
  ["Incidents", "Rotate the exposed Azure admin key", "Waiting for you"],
  ["Engineer", "Merge the Usage speed fix (#8672)", "Done"],
  ["UX", "Let 'Everyday work' connect your accounts?", "Done"],
  ["Optimizer", "Resize the prod read replica E8 to E4", "Approved"],
  ["Engineer", "Hide saved secrets in agent tool output", "Done"],
] as const;

/** A stand-in for the published "Agent work" app (a Site frame in production). */
function AgentWorkApp() {
  return (
    <div className="h-full overflow-auto bg-bg px-8 py-6">
      <h1 className="text-lg font-semibold text-fg">Agent work</h1>
      <div className="mt-4 flex flex-wrap gap-2 text-sm">
        {["All agents 132", "UX 17", "Engineer 32", "Incidents 17", "Optimizer 66"].map((chip, index) => (
          <span
            key={chip}
            className={cn(
              "rounded-full border px-3 py-1",
              index === 0 ? "border-fg text-fg" : "border-border text-fg-muted",
            )}
          >
            {chip}
          </span>
        ))}
      </div>
      <div className="mt-6 grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-3">
        {APP_CARDS.map(([agent, title, state]) => (
          <div key={title} className="rounded-[12px] border border-border bg-surface p-4">
            <p className="text-xs text-fg-muted">{agent}</p>
            <p className="mt-2 text-sm font-medium text-fg">{title}</p>
            <p className="mt-3 text-xs text-fg-subtle">{state}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
