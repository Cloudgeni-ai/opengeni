import type { BrowserIdentity, BrowserSession } from "@opengeni/sdk/interaction";
import { CircleAlertIcon, Globe2Icon, LoaderCircleIcon, MoonIcon, PlusIcon } from "lucide-react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { placementLabel } from "./labels";
import type { BrowserResumeAttempt } from "./types";

export function BrowserLifecyclePanel(props: {
  session: BrowserSession;
  attempt: BrowserResumeAttempt | null;
  onResume: () => void;
}) {
  const t = useOpenGeniText();
  const failed = props.attempt?.error ?? null;
  const sleeping = props.session.lifecycle === "suspended" && !props.attempt?.running;
  const label = failed
    ? t("browserViewer.browserCouldNotReopen")
    : props.session.lifecycle === "suspending"
      ? t("browserViewer.savingBrowserState")
      : props.session.lifecycle === "restoring" || props.attempt?.running
        ? t("browserViewer.openingBrowser")
        : props.session.lifecycle === "starting"
          ? t("browserViewer.startingBrowser")
          : t("browserViewer.browserIsSleeping");
  const detail = failed
    ? t("browserViewer.browserCouldNotReopenDetail")
    : sleeping
      ? t("browserViewer.itsPrivateStateIsSaved")
      : t("browserViewer.theBrowserWillReconnectHere");
  return (
    <div className="grid min-h-0 flex-1 place-items-center bg-og-bg p-6 text-center">
      <div className="max-w-sm">
        <span className="mx-auto grid size-10 place-items-center rounded-og-md border border-og-border bg-og-surface-1 text-og-fg-muted">
          {failed ? (
            <CircleAlertIcon aria-hidden="true" className="size-4.5 text-og-danger" />
          ) : sleeping ? (
            <MoonIcon aria-hidden="true" className="size-4.5" />
          ) : (
            <LoaderCircleIcon
              aria-hidden="true"
              className="size-4.5 motion-safe:animate-og-tw-spin"
            />
          )}
        </span>
        <p className="mt-3 text-og-menu font-medium text-og-fg">{label}</p>
        <p className="mt-1 text-og-control leading-5 text-og-fg-muted">{detail}</p>
        {failed || sleeping ? (
          <button
            type="button"
            onClick={props.onResume}
            className="mt-4 inline-flex h-8 items-center rounded-og-sm border border-og-primary-border bg-og-primary px-3 text-og-control font-medium text-og-primary-fg transition hover:bg-og-primary-hover"
          >
            {t("browserViewer.openBrowser")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function BrowserUnselectedPanel(props: {
  unavailableBrowser: BrowserSession | undefined;
  peerCount: number;
  creating: boolean;
  onCreate: () => void;
}) {
  const t = useOpenGeniText();
  return (
    <div className="grid min-h-0 flex-1 place-items-center bg-og-bg p-6 text-center">
      <div className="max-w-sm">
        <span className="mx-auto grid size-10 place-items-center rounded-og-md border border-og-border bg-og-surface-1 text-og-fg-muted">
          <Globe2Icon className="size-4.5" />
        </span>
        {props.unavailableBrowser ? (
          <BrowserUnavailableNotice session={props.unavailableBrowser} />
        ) : (
          <p className="mt-3 text-og-menu font-medium text-og-fg">
            {t("browserViewer.noBrowserForThisAgent")}
          </p>
        )}
        <p className="mt-1 text-og-control leading-5 text-og-fg-muted">
          {props.peerCount === 1
            ? t("browserViewer.oneWorkspaceBrowserIsAvailable")
            : t("browserViewer.peercountWorkspaceBrowsersAreAvailable", {
                peerCount: props.peerCount,
              })}
        </p>
        <button
          type="button"
          disabled={props.creating}
          onClick={props.onCreate}
          className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-og-sm border border-og-primary-border bg-og-primary px-3 text-og-control font-medium text-og-primary-fg transition hover:bg-og-primary-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          <PlusIcon className="size-3.5" />
          {props.creating ? t("browserViewer.opening") : t("browserViewer.newBrowser")}
        </button>
      </div>
    </div>
  );
}

export function BrowserUnavailableNotice({
  session,
  canOpenNewBrowser = true,
}: {
  session: BrowserSession;
  canOpenNewBrowser?: boolean;
}) {
  const t = useOpenGeniText();
  const reason =
    session.failureCode === "provider_deadline_rotation"
      ? t("browserViewer.theComputerRunningItReached")
      : session.failureCode === "source_placement_changed"
        ? t("browserViewer.thisChatMovedToAnother")
        : session.failureCode === "idle_released"
          ? t("browserViewer.itStoppedAfterItWent")
          : session.lifecycle === "failed"
            ? t("browserViewer.itStoppedUnexpectedly")
            : t("browserViewer.theConnectionToItWas");
  return (
    <div role="status">
      <p className="mt-3 text-og-menu font-medium text-og-fg">
        {t("browserViewer.browserUnavailable")}
      </p>
      <p className="mt-1 break-words text-og-control leading-5 text-og-fg-muted">
        {t(canOpenNewBrowser ? "browserViewer.nameReasonOpenANew" : "browserViewer.nameReason", {
          name: session.name,
          reason,
        })}
      </p>
    </div>
  );
}

export function BrowserSessionGroup(props: {
  label: string;
  sessions: BrowserSession[];
  identities: BrowserIdentity[];
  selectedId: string | null;
  interventionCounts: Map<string, number>;
  onSelect: (id: string) => void;
}) {
  const t = useOpenGeniText();
  if (props.sessions.length === 0) return null;
  return (
    <div className="py-1">
      <p className="px-2 pb-1 text-[10px] font-medium uppercase tracking-[0.12em] text-og-fg-subtle">
        {props.label}
      </p>
      {props.sessions.map((session) => {
        const identity = props.identities.find((candidate) => candidate.id === session.identityId);
        const interventionCount = props.interventionCounts.get(session.id) ?? 0;
        return (
          <button
            key={session.id}
            type="button"
            aria-label={`${session.name}${identity ? ` · ${identity.name}` : ""} · ${placementLabel(t, session)}`}
            aria-pressed={session.id === props.selectedId}
            onClick={() => props.onSelect(session.id)}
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
                {identity ? `${identity.name} · ` : ""}
                {placementLabel(t, session)}
              </span>
            </span>
            {interventionCount > 0 ? (
              <span className="rounded-full bg-og-status-waiting/12 px-1.5 py-0.5 text-[10px] font-medium text-og-status-waiting">
                {interventionCount}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
