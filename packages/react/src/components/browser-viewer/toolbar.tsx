import type {
  AttachedBrowserBridge,
  AttachedBrowserDevice,
  BrowserIdentity,
  BrowserRevision,
  BrowserSession,
  SiteAuthConnection,
} from "@opengeni/sdk/interaction";
import {
  ChevronDownIcon,
  Globe2Icon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { Tooltip, TooltipContent, TooltipTrigger } from "../tooltip";
import { useViewerMenuDismiss } from "../use-viewer-menu-dismiss";
import { browserConnectionLabel, placementLabel } from "./labels";
import { BrowserLaunchMenu } from "./launch-menu";
import { BrowserProfileMenu } from "./profile-menu";
import { BrowserSessionGroup } from "./sessions-panel";
import type { BrowserLaunchChoice } from "./types";

export function BrowserToolbar(props: {
  sessions: BrowserSession[];
  relevantSessionIds: Set<string>;
  selectedSessionId: string | null;
  attachedBridges: AttachedBrowserBridge[];
  attachedDevices: AttachedBrowserDevice[];
  identities: BrowserIdentity[];
  selectedProfile: BrowserIdentity | null;
  baseRevisionOrdinal: number | null;
  profileHistory: { identityId: string; loading: boolean; revisions: BrowserRevision[] } | null;
  authConnections: SiteAuthConnection[];
  creating: boolean;
  savingProfile: boolean;
  refreshing: boolean;
  interventionCounts: Map<string, number>;
  onSelect: (id: string) => void;
  onFollow: () => void;
  onCreate: (choice?: BrowserLaunchChoice) => void;
  onSaveProfile: (newProfileName?: string) => Promise<boolean>;
  onUpdateProfile: (
    identity: BrowserIdentity,
    update: { name?: string; status?: "active" | "archived"; defaultRevisionId?: string },
  ) => Promise<boolean>;
  onOpenProfileVersion: (identityId: string, baseRevisionId: string) => void;
  onRefresh: () => void;
  setupUrl?: string | undefined;
  extensionName?: string | undefined;
}) {
  const t = useOpenGeniText();
  const detailsRef = useViewerMenuDismiss();
  const selected = props.sessions.find((session) => session.id === props.selectedSessionId);
  const current = props.sessions.filter((session) => props.relevantSessionIds.has(session.id));
  const others = props.sessions.filter((session) => !props.relevantSessionIds.has(session.id));
  const choose = (id: string) => {
    props.onSelect(id);
    detailsRef.current?.removeAttribute("open");
  };
  return (
    <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-og-border bg-og-surface-1 px-2">
      <details ref={detailsRef} className="min-w-0">
        <summary className="flex h-7 max-w-52 cursor-pointer list-none items-center gap-2 rounded-og-sm px-2 text-og-control text-og-fg transition hover:bg-og-surface-2 [&::-webkit-details-marker]:hidden">
          <Globe2Icon className="size-3.5 shrink-0 text-og-fg-muted" />
          <span className="truncate font-medium">
            {selected?.name ?? t("browserViewer.browser")}
          </span>
          {(props.interventionCounts.get(selected?.id ?? "") ?? 0) > 0 ? (
            <span className="size-1.5 shrink-0 rounded-full bg-og-status-waiting" />
          ) : null}
          <ChevronDownIcon className="size-3 shrink-0 text-og-fg-subtle" />
        </summary>
        <div className="absolute left-2 top-10 z-30 flex max-h-[calc(100%-3rem)] w-72 max-w-[calc(100%-1rem)] flex-col overflow-hidden rounded-og-md border border-og-border bg-og-surface-1 p-1 shadow-og-tw-xl">
          <div className="min-h-0 max-h-96 overflow-y-auto overscroll-contain">
            <BrowserSessionGroup
              label={t("browserViewer.currentAgent")}
              sessions={current}
              identities={props.identities}
              selectedId={props.selectedSessionId}
              interventionCounts={props.interventionCounts}
              onSelect={choose}
            />
            <BrowserSessionGroup
              label={t("browserViewer.workspaceBrowsers")}
              sessions={others}
              identities={props.identities}
              selectedId={props.selectedSessionId}
              interventionCounts={props.interventionCounts}
              onSelect={choose}
            />
          </div>
          <div className="mt-1 flex shrink-0 gap-1 border-t border-og-border pt-1">
            {current.length > 0 ? (
              <MenuButton onClick={props.onFollow}>{t("browserViewer.followAgent")}</MenuButton>
            ) : null}
            <MenuButton onClick={() => props.onCreate()} disabled={props.creating}>
              <PlusIcon className="size-3.5" /> {t("browserViewer.newBrowser")}
            </MenuButton>
          </div>
        </div>
      </details>
      <span className="min-w-0 flex-1 truncate text-og-xs text-og-fg-subtle">
        {placementLabel(t, selected)}
      </span>
      <BrowserProfileMenu
        session={selected ?? null}
        identity={props.selectedProfile}
        baseRevisionOrdinal={props.baseRevisionOrdinal}
        history={props.profileHistory}
        authConnections={props.authConnections}
        saving={props.savingProfile}
        onSave={props.onSaveProfile}
        onUpdate={props.onUpdateProfile}
        onOpenVersion={props.onOpenProfileVersion}
      />
      <button
        type="button"
        onClick={props.onRefresh}
        className="grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg"
        aria-label={t("browserViewer.refreshBrowsers")}
      >
        <RefreshCwIcon className={cn("size-3.5", props.refreshing && "animate-og-tw-spin")} />
      </button>
      <BrowserLaunchMenu
        attachedBridges={props.attachedBridges}
        attachedDevices={props.attachedDevices}
        identities={props.identities}
        creating={props.creating}
        mutatingProfile={props.savingProfile}
        onCreate={props.onCreate}
        onRestore={(identity) => props.onUpdateProfile(identity, { status: "active" })}
        setupUrl={props.setupUrl}
        extensionName={props.extensionName}
      />
    </div>
  );
}

function MenuButton(props: { children: ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={props.onClick}
      disabled={props.disabled}
      className="flex h-7 flex-1 items-center justify-center gap-1 rounded-og-sm px-2 text-og-control text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg disabled:opacity-50"
    >
      {props.children}
    </button>
  );
}

/** The connection, inline at the end of the address: nothing while live. */
export function BrowserConnectionBadge(props: { state: string }) {
  const t = useOpenGeniText();
  if (props.state === "live") return null;
  const failed = props.state === "error";
  const semantic = props.state === "semantic";
  return (
    <span
      role="status"
      className={cn(
        "flex shrink-0 items-center gap-1.5 text-og-xs",
        failed ? "text-og-status-failed" : "text-og-fg-subtle",
      )}
    >
      {failed || semantic ? (
        <span
          aria-hidden="true"
          className={cn(
            "size-1.5 rounded-full",
            failed ? "bg-og-status-failed" : "bg-og-status-running",
          )}
        />
      ) : (
        <LoaderCircleIcon aria-hidden="true" className="size-3 animate-og-tw-spin" />
      )}
      {browserConnectionLabel(t, props.state)}
    </span>
  );
}

/** One square icon button with a tooltip, the same everywhere in the viewer. */
export function ViewerIconButton({
  label,
  pressed,
  className,
  children,
  ...button
}: {
  label: string;
  pressed?: boolean;
  className?: string | undefined;
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean | undefined;
  "aria-disabled"?: boolean | undefined;
  "aria-expanded"?: boolean | undefined;
  "aria-controls"?: string | undefined;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          {...button}
          className={cn(
            "grid size-7 shrink-0 place-items-center rounded-og-sm text-og-fg-muted outline-hidden transition-colors duration-100",
            "hover:bg-og-surface-2 hover:text-og-fg focus-visible:ring-2 focus-visible:ring-og-accent",
            "disabled:pointer-events-none disabled:opacity-35",
            pressed && "bg-og-surface-2 text-og-fg",
            className,
          )}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
