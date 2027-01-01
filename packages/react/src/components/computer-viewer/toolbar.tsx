import type { ComputerSession, ComputerTarget } from "@opengeni/sdk/interaction";
import {
  ChevronDownIcon,
  CircleAlertIcon,
  LoaderCircleIcon,
  MonitorIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { useViewerMenuDismiss } from "../use-viewer-menu-dismiss";
import {
  computerFailureMessage,
  isAttachedChromeGenerationLoss,
  lifecycleLabel,
  placementLabel,
  platformLabel,
} from "./labels";
import { ComputerTargetPicker } from "./target-picker";
import { StableLabel } from "../../lib/stable-label";

export function ComputerUnselectedPanel(props: {
  peerCount: number;
  creating: boolean;
  error: Error | null;
  generationLoss: boolean;
  onCreate: () => void;
}) {
  const t = useOpenGeniText();
  return (
    <div className="grid min-h-0 flex-1 place-items-center bg-og-bg p-6 text-center">
      <div className="max-w-sm">
        <span className="mx-auto grid size-10 place-items-center rounded-og-md border border-og-border bg-og-surface-1 text-og-fg-muted">
          {props.error || props.generationLoss ? (
            <CircleAlertIcon className="size-4.5 text-og-danger" />
          ) : (
            <LoaderCircleIcon className="size-4.5 animate-og-tw-spin" />
          )}
        </span>
        <p className="mt-3 text-og-menu font-medium text-og-fg">
          {props.generationLoss
            ? t("computerViewer.chromeReconnectedOpenAFresh")
            : props.error
              ? t("computerViewer.desktopDidnTOpen")
              : t("computerViewer.openingDesktop")}
        </p>
        <p className="mt-1 text-og-control leading-5 text-og-fg-muted">
          {props.generationLoss
            ? t("computerViewer.thisChromeProfileIsLive")
            : (props.error?.message ??
              (props.peerCount === 1
                ? t("computerViewer.preparingThisAgentSDesktop2")
                : t("computerViewer.preparingThisAgentSDesktop3", { peerCount: props.peerCount })))}
        </p>
        {props.error && !props.generationLoss ? (
          <button
            type="button"
            disabled={props.creating}
            onClick={props.onCreate}
            className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-og-sm border border-og-border bg-og-surface-1 px-3 text-og-control font-medium text-og-fg transition hover:bg-og-surface-2 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {props.creating ? (
              <LoaderCircleIcon className="size-3.5 animate-og-tw-spin" />
            ) : (
              <RotateCcwIcon className="size-3.5" />
            )}
            <StableLabel>{t("computerViewer.tryAgain")}</StableLabel>
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function ComputerToolbar(props: {
  sessions: ComputerSession[];
  relevantSessionIds: Set<string>;
  selectedSessionId: string | null;
  creating: boolean;
  refreshing: boolean;
  interventionCounts: Map<string, number>;
  targets: ComputerTarget[];
  selectedTargetId: string | null;
  targetsLoading: boolean;
  onSelectTarget: (id: string) => void;
  onSelect: (id: string) => void;
  onFollow: () => void;
  onCreate?: (() => void) | undefined;
  onRefresh: () => void;
}) {
  const t = useOpenGeniText();
  const detailsRef = useViewerMenuDismiss();
  const selected = props.sessions.find((session) => session.id === props.selectedSessionId);
  const current = props.sessions.filter((session) => props.relevantSessionIds.has(session.id));
  const others = props.sessions.filter((session) => !props.relevantSessionIds.has(session.id));
  const closeMenu = (restoreFocus: boolean) => {
    detailsRef.current?.removeAttribute("open");
    if (restoreFocus) detailsRef.current?.querySelector("summary")?.focus();
  };
  const choose = (id: string, restoreFocus: boolean) => {
    props.onSelect(id);
    closeMenu(restoreFocus);
  };
  return (
    <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-og-border bg-og-surface-1 px-2">
      <details ref={detailsRef} className="min-w-0">
        <summary className="flex h-7 max-w-32 cursor-pointer list-none items-center gap-2 rounded-og-sm px-2 text-og-control text-og-fg transition hover:bg-og-surface-2 @sm/computer-viewer:max-w-52 [&::-webkit-details-marker]:hidden">
          <MonitorIcon className="size-3.5 shrink-0 text-og-fg-muted" />
          <span className="truncate font-medium">
            {selected?.name === "Computer"
              ? t("computerViewer.desktop")
              : (selected?.name ?? t("computerViewer.desktop"))}
          </span>
          {(props.interventionCounts.get(selected?.id ?? "") ?? 0) > 0 ? (
            <span className="size-1.5 shrink-0 rounded-full bg-og-status-waiting" />
          ) : null}
          <ChevronDownIcon className="size-3 shrink-0 text-og-fg-subtle" />
        </summary>
        <div className="absolute left-2 top-10 z-30 flex max-h-[calc(100%-3rem)] w-72 max-w-[calc(100%-1rem)] flex-col overflow-hidden rounded-og-md border border-og-border bg-og-surface-1 p-1 shadow-og-tw-xl">
          <div className="min-h-0 max-h-96 overflow-y-auto overscroll-contain">
            <ComputerSessionGroup
              label={t("computerViewer.currentAgent")}
              sessions={current}
              selectedId={props.selectedSessionId}
              interventionCounts={props.interventionCounts}
              onSelect={choose}
            />
            <ComputerSessionGroup
              label={t("computerViewer.otherAgents")}
              sessions={others}
              selectedId={props.selectedSessionId}
              interventionCounts={props.interventionCounts}
              onSelect={choose}
            />
          </div>
          <div className="mt-1 flex shrink-0 gap-1 border-t border-og-border pt-1">
            {current.length > 0 ? (
              <MenuButton
                onClick={(event) => {
                  props.onFollow();
                  closeMenu(event.detail === 0);
                }}
              >
                {t("computerViewer.followAgent")}
              </MenuButton>
            ) : null}
            {props.onCreate ? (
              <MenuButton
                onClick={(event) => {
                  props.onCreate?.();
                  closeMenu(event.detail === 0);
                }}
                disabled={props.creating}
              >
                <PlusIcon className="size-3.5" /> {t("computerViewer.newDesktop")}
              </MenuButton>
            ) : null}
          </div>
        </div>
      </details>
      <span className="min-w-0 flex-1 truncate text-og-xs text-og-fg-subtle">
        {selected ? `${platformLabel(t, selected)} · ${placementLabel(t, selected)}` : ""}
      </span>
      <ComputerTargetPicker
        targets={props.targets}
        selectedTargetId={props.selectedTargetId}
        loading={props.targetsLoading}
        onSelect={props.onSelectTarget}
      />
      <button
        type="button"
        onClick={props.onRefresh}
        disabled={props.refreshing}
        aria-busy={props.refreshing}
        className="grid size-7 place-items-center rounded-og-sm text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg"
        aria-label={t("computerViewer.refreshDesktops")}
      >
        <RefreshCwIcon className={cn("size-3.5", props.refreshing && "animate-og-tw-spin")} />
      </button>
      {props.onCreate ? (
        <button
          type="button"
          onClick={props.onCreate}
          disabled={props.creating}
          className="hidden size-7 place-items-center rounded-og-sm text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg disabled:opacity-40 @sm/computer-viewer:grid"
          aria-label={t("computerViewer.openANewDesktop")}
        >
          {props.creating ? (
            <LoaderCircleIcon className="size-3.5 animate-og-tw-spin" />
          ) : (
            <PlusIcon className="size-3.5" />
          )}
        </button>
      ) : null}
    </div>
  );
}

function ComputerSessionGroup(props: {
  label: string;
  sessions: ComputerSession[];
  selectedId: string | null;
  interventionCounts: Map<string, number>;
  onSelect: (id: string, restoreFocus: boolean) => void;
}) {
  const t = useOpenGeniText();
  if (props.sessions.length === 0) return null;
  return (
    <div className="py-1">
      <p className="px-2 pb-1 text-[10px] font-medium uppercase tracking-[0.12em] text-og-fg-subtle">
        {props.label}
      </p>
      {props.sessions.map((session) => {
        const interventionCount = props.interventionCounts.get(session.id) ?? 0;
        return (
          <button
            key={session.id}
            type="button"
            onClick={(event) => props.onSelect(session.id, event.detail === 0)}
            aria-pressed={session.id === props.selectedId}
            className={cn(
              "flex w-full items-center gap-2 rounded-og-sm px-2 py-1.5 text-left transition hover:bg-og-surface-2",
              session.id === props.selectedId && "bg-og-surface-2",
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                session.lifecycle === "active" ? "bg-og-status-running" : "bg-og-fg-subtle",
              )}
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-og-control text-og-fg">{session.name}</span>
              <span className="block truncate text-og-xs text-og-fg-subtle">
                {platformLabel(t, session)} · {placementLabel(t, session)}
              </span>
            </span>
            {interventionCount > 0 ? (
              <span className="rounded-full bg-og-status-waiting/10 px-1.5 py-0.5 text-[10px] font-medium text-og-status-waiting">
                {interventionCount}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function MenuButton(props: {
  children: ReactNode;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
}) {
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

export function ComputerLifecyclePanel(props: {
  session: ComputerSession;
  creating: boolean;
  onRefresh: () => Promise<void>;
  onRetry: () => void;
}) {
  const t = useOpenGeniText();
  const generationLoss = isAttachedChromeGenerationLoss(props.session);
  const failed = ["failed", "lost", "repair_required"].includes(props.session.lifecycle);
  const retryCreatesSession = ["failed", "lost"].includes(props.session.lifecycle);
  return (
    <div className="grid min-h-0 flex-1 place-items-center bg-og-bg p-6">
      <div className="max-w-sm text-center">
        {failed ? (
          <CircleAlertIcon className="mx-auto size-5 text-og-danger" />
        ) : (
          <LoaderCircleIcon className="mx-auto size-5 animate-og-tw-spin text-og-fg-muted" />
        )}
        <p className="mt-3 text-og-menu font-medium text-og-fg">
          {generationLoss
            ? t("computerViewer.chromeReconnectedOpenAFresh")
            : failed
              ? t("computerViewer.desktopNeedsAttention")
              : lifecycleLabel(t, props.session.lifecycle)}
        </p>
        <p className="mt-1 text-og-control leading-5 text-og-fg-muted">
          {generationLoss
            ? t("computerViewer.thisChromeProfileIsLive")
            : (computerFailureMessage(t, props.session) ??
              t("computerViewer.theDesktopIsBeingPrepared"))}
        </p>
        {failed && !generationLoss ? (
          <button
            type="button"
            onClick={() => (retryCreatesSession ? props.onRetry() : void props.onRefresh())}
            disabled={props.creating}
            className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-og-sm border border-og-border bg-og-surface-1 px-3 text-og-control font-medium text-og-fg transition hover:bg-og-surface-2"
          >
            {props.creating ? (
              <LoaderCircleIcon className="size-3.5 animate-og-tw-spin" />
            ) : (
              <RotateCcwIcon className="size-3.5" />
            )}
            <StableLabel>
              {retryCreatesSession ? t("computerViewer.tryAgain") : t("computerViewer.checkAgain")}
            </StableLabel>
          </button>
        ) : null}
      </div>
    </div>
  );
}
