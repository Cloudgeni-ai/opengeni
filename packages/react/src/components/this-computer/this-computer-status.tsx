import {
  thisComputerReady,
  type ThisComputerPlatform,
  type ThisComputerStatus,
} from "@opengeni/sdk/this-computer";
import { LaptopIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useOpenGeniText } from "../../messages/runtime";
import {
  defaultThisComputerLabels,
  thisComputerStalledLabels,
  type ThisComputerLabels,
} from "./labels";
import {
  useReadWhileUnknown,
  useWatchThisComputer,
  type UseThisComputerResult,
} from "./use-this-computer";

/** What the status pieces show for a computer, in order of what matters. */
export type ThisComputerView =
  | "hidden"
  /** Not on: never set up, turned off, or removed on the server (e.g. from Machines). */
  | "off"
  | "setting_up"
  | "finish_setup"
  | "ready"
  | "reconnecting"
  | "paused"
  | "resuming";

export function thisComputerView(status: ThisComputerStatus | null): ThisComputerView {
  if (!status || status.state === "unavailable") return "hidden";
  if (status.state === "paused") return status.busy ? "resuming" : "paused";
  if (status.state === "connected") {
    if (!thisComputerReady(status)) return "finish_setup";
    return status.reconnecting ? "reconnecting" : "ready";
  }
  return status.busy ? "setting_up" : "off";
}

/**
 * The error to show beside a view, or null. Removal on the server isn't one:
 * the computer is simply off, and turning it on registers it again.
 */
export function thisComputerError(
  computer: Pick<UseThisComputerResult, "status" | "actionError">,
  labels: ThisComputerLabels,
): string | null {
  const { status, actionError } = computer;
  if (status?.errorCode === "removed" && !status.busy) {
    return actionError ? labels.error(null, actionError) : null;
  }
  return actionError !== null || status?.error
    ? labels.error(status?.errorCode ?? null, status?.error || actionError || null)
    : null;
}

/** Why it isn't back, to show with Try again; null while an action is trying. */
function reconnectError(
  computer: UseThisComputerResult,
  labels: ThisComputerLabels,
): string | null {
  return computer.acting || computer.pending ? null : thisComputerError(computer, labels);
}

function percent(status: ThisComputerStatus | null): string {
  return status?.setupProgress === undefined ? "" : ` ${Math.round(status.setupProgress * 100)}%`;
}

/**
 * While turning it on: the download's progress for the app's own agent, or
 * connecting for an existing agent, which has nothing to download.
 */
function settingUpLine(status: ThisComputerStatus | null, labels: ThisComputerLabels): string {
  const machineName = status?.machineName ?? "";
  return status?.management === "service"
    ? labels.reconnecting(machineName)
    : `${labels.settingUp(machineName)}${percent(status)}`;
}

function storageKey(workspaceId: string) {
  return `opengeni.desktop.thisComputer.dismissed.${workspaceId}`;
}

/** "Not now" on the offer, remembered per workspace on this device. */
export function useThisComputerOfferDismissed(workspaceId: string): [boolean, () => void] {
  const read = useCallback(() => {
    try {
      return window.localStorage.getItem(storageKey(workspaceId)) === "1";
    } catch {
      return false;
    }
  }, [workspaceId]);
  const [dismissed, setDismissed] = useState(read);
  useEffect(() => setDismissed(read()), [read]);
  const dismiss = useCallback(() => {
    try {
      window.localStorage.setItem(storageKey(workspaceId), "1");
    } catch {
      // Hidden for this page only.
    }
    setDismissed(true);
  }, [workspaceId]);
  return [dismissed, dismiss];
}

export interface ThisComputerOfferProps {
  computer: UseThisComputerResult;
  labels?: ThisComputerLabels;
  /** Opens `ThisComputerSetup`. */
  onSetup(): void;
  /** The person chose "Not now" earlier; the offer stays away until set up. */
  dismissed?: boolean;
  onDismiss?(): void;
  /** The mark beside the title; a laptop by default. */
  icon?: ReactNode;
  className?: string | undefined;
}

/**
 * A small card for a sidebar or panel, only while there's something to do:
 * the offer to set up, setup in progress, finishing the permissions, or
 * resuming a paused computer. Shows nothing once it's ready.
 */
export function ThisComputerOffer({
  computer,
  labels: given,
  onSetup,
  dismissed = false,
  onDismiss,
  icon,
  className,
}: ThisComputerOfferProps) {
  const catalogText = useOpenGeniText();
  const labels = given ?? defaultThisComputerLabels(catalogText);
  const { status } = computer;
  const view = thisComputerView(status);
  const machineName = status?.machineName ?? "";
  const mark = icon ?? <LaptopIcon aria-hidden />;
  const classes = ["og-tc-offer", className].filter(Boolean).join(" ");
  useWatchThisComputer(computer);
  // Something is wrong, or it has taken too long: say what, with Try again.
  const error = view === "reconnecting" ? reconnectError(computer, labels) : null;

  if (view === "reconnecting" && (error || computer.stalled)) {
    return (
      <div className={classes} data-view={view} role="status">
        <span className="og-tc-offer-mark">{mark}</span>
        <span className="og-tc-offer-line">
          {error ??
            thisComputerStalledLabels(labels, catalogText).stalled(
              status?.waitingOn ?? null,
              machineName,
            )}
        </span>
        <button
          type="button"
          className="og-tc-button og-tc-secondary og-tc-small"
          disabled={computer.acting}
          onClick={() => void computer.turnOn()}
        >
          {labels.tryAgain}
        </button>
      </div>
    );
  }
  if (view === "setting_up" || view === "resuming" || view === "reconnecting") {
    return (
      <div className={classes} data-view={view} role="status">
        <span className="og-tc-spinner" aria-hidden />
        <span className="og-tc-offer-line">
          {view === "resuming"
            ? labels.resuming
            : view === "reconnecting"
              ? labels.reconnecting(machineName)
              : settingUpLine(status, labels)}
        </span>
      </div>
    );
  }
  if (view === "paused") {
    return (
      <div className={classes} data-view={view}>
        <span className="og-tc-offer-mark">{mark}</span>
        <span className="og-tc-offer-line">{labels.paused(machineName)}</span>
        <button
          type="button"
          className="og-tc-button og-tc-secondary og-tc-small"
          disabled={computer.acting}
          onClick={() => void computer.resume()}
        >
          {labels.resume}
        </button>
      </div>
    );
  }
  if (view === "finish_setup") {
    return (
      <div className={classes} data-view={view} data-card="">
        <div className="og-tc-offer-head">
          <span className="og-tc-offer-mark">{mark}</span>
          <div>
            <p className="og-tc-offer-title">{labels.finishSetup}</p>
            <p className="og-tc-offer-text">{labels.finishSetupDetail}</p>
          </div>
        </div>
        <div className="og-tc-offer-actions">
          <button
            type="button"
            className="og-tc-button og-tc-primary og-tc-small"
            onClick={onSetup}
          >
            {labels.finishSetup}
          </button>
        </div>
      </div>
    );
  }
  if (view !== "off" || dismissed) return null;
  return (
    <div className={classes} data-view={view} data-card="">
      <div className="og-tc-offer-head">
        <span className="og-tc-offer-mark">{mark}</span>
        <div>
          <p className="og-tc-offer-title">{labels.title}</p>
          <p className="og-tc-offer-text">{labels.offer(machineName)}</p>
        </div>
        {onDismiss ? (
          <button
            type="button"
            className="og-tc-offer-dismiss"
            aria-label={labels.notNow}
            onClick={onDismiss}
          >
            <XIcon aria-hidden />
          </button>
        ) : null}
      </div>
      <div className="og-tc-offer-actions">
        <button type="button" className="og-tc-button og-tc-primary og-tc-small" onClick={onSetup}>
          {labels.offerAction}
        </button>
      </div>
    </div>
  );
}

export interface ThisComputerPanelProps {
  computer: UseThisComputerResult;
  platform: ThisComputerPlatform;
  labels?: ThisComputerLabels;
  /** Opens `ThisComputerSetup`. */
  onSetup(): void;
  icon?: ReactNode;
  className?: string | undefined;
}

/**
 * The full control for a settings page: whether agents can use this
 * computer, and turning it on, finishing setup, pausing, resuming and
 * turning it off (after a confirmation).
 */
export function ThisComputerPanel({
  computer,
  platform,
  labels: given,
  onSetup,
  icon,
  className,
}: ThisComputerPanelProps) {
  const catalogText = useOpenGeniText();
  const labels = given ?? defaultThisComputerLabels(catalogText);
  const { status } = computer;
  const view = thisComputerView(status);
  const [confirmingOff, setConfirmingOff] = useState(false);
  useEffect(() => {
    if (view !== "ready" && view !== "reconnecting" && view !== "paused" && view !== "finish_setup")
      setConfirmingOff(false);
  }, [view]);
  useReadWhileUnknown(computer);
  useWatchThisComputer(computer);
  if (view === "hidden") {
    if (status !== null) return null;
    // Before the app's first reading of this computer (the hook keeps reading
    // until one succeeds): the panel waits in place, its control still coming.
    return (
      <section className={["og-tc-panel", className].filter(Boolean).join(" ")} data-view="waiting">
        <div className="og-tc-panel-row">
          <span className="og-tc-offer-mark">{icon ?? <LaptopIcon aria-hidden />}</span>
          <div className="og-tc-panel-text">
            <p className="og-tc-offer-title">{labels.title}</p>
            <p className="og-tc-offer-text" role="status">
              {labels.card.subtitle}
            </p>
          </div>
          <div className="og-tc-panel-actions">
            <span className="og-tc-spinner" aria-hidden />
          </div>
        </div>
      </section>
    );
  }
  const machineName = status?.machineName ?? "";
  const error = thisComputerError(computer, labels);
  const stalled = view === "reconnecting" && computer.stalled === true;
  const retry = stalled || (view === "reconnecting" && reconnectError(computer, labels) !== null);

  let line: string;
  let actions: ReactNode;
  switch (view) {
    case "ready":
    case "reconnecting":
      line =
        view === "ready"
          ? labels.ready(machineName)
          : stalled
            ? thisComputerStalledLabels(labels, catalogText).stalled(
                status?.waitingOn ?? null,
                machineName,
              )
            : labels.reconnecting(machineName);
      actions = (
        <>
          {retry ? (
            <button
              type="button"
              className="og-tc-button og-tc-primary og-tc-small"
              disabled={computer.acting}
              onClick={() => void computer.turnOn()}
            >
              {labels.tryAgain}
            </button>
          ) : null}
          <button
            type="button"
            className="og-tc-button og-tc-secondary og-tc-small"
            disabled={computer.acting}
            onClick={() => void computer.pause()}
          >
            {labels.pause}
          </button>
        </>
      );
      break;
    case "paused":
      line = labels.paused(machineName);
      actions = (
        <button
          type="button"
          className="og-tc-button og-tc-primary og-tc-small"
          disabled={computer.acting}
          onClick={() => void computer.resume()}
        >
          {labels.resume}
        </button>
      );
      break;
    case "resuming":
      line = labels.resuming;
      actions = <span className="og-tc-spinner" aria-hidden />;
      break;
    case "finish_setup":
      line = labels.finishSetupDetail;
      actions = (
        <button type="button" className="og-tc-button og-tc-primary og-tc-small" onClick={onSetup}>
          {labels.finishSetup}
        </button>
      );
      break;
    case "setting_up":
      line = settingUpLine(status, labels);
      actions = <span className="og-tc-spinner" aria-hidden />;
      break;
    default:
      line = labels.offer(machineName);
      actions = (
        <button type="button" className="og-tc-button og-tc-primary og-tc-small" onClick={onSetup}>
          {labels.turnOn}
        </button>
      );
  }
  const connected =
    view === "ready" || view === "reconnecting" || view === "paused" || view === "finish_setup";
  return (
    <section className={["og-tc-panel", className].filter(Boolean).join(" ")} data-view={view}>
      <div className="og-tc-panel-row">
        <span className="og-tc-offer-mark">{icon ?? <LaptopIcon aria-hidden />}</span>
        <div className="og-tc-panel-text">
          <p className="og-tc-offer-title">
            {labels.title}
            <span className="og-tc-dot" data-view={view} aria-hidden />
          </p>
          <p className="og-tc-offer-text" role="status">
            {line}
          </p>
        </div>
        <div className="og-tc-panel-actions">{actions}</div>
      </div>
      {error ? (
        <p className="og-tc-error" role="alert">
          {error}
        </p>
      ) : null}
      {connected && computer.canDisconnect ? (
        confirmingOff ? (
          <div className="og-tc-confirm" role="group" aria-label={labels.turnOff}>
            <p>{labels.turnOffConfirm(machineName)}</p>
            <div>
              <button
                type="button"
                className="og-tc-button og-tc-quiet og-tc-small"
                onClick={() => setConfirmingOff(false)}
              >
                {labels.cancel}
              </button>
              <button
                type="button"
                className="og-tc-button og-tc-danger og-tc-small"
                disabled={computer.acting}
                onClick={() => void computer.disconnect().then(() => setConfirmingOff(false))}
              >
                {computer.acting ? labels.turningOff : labels.turnOff}
              </button>
            </div>
          </div>
        ) : (
          <p className="og-tc-panel-foot">
            <span>
              {status?.management === "service"
                ? catalogText("thisComputer.servicePauseHint")
                : view === "paused"
                  ? labels.resumeHint(platform)
                  : labels.pauseHint(platform)}
            </span>
            <button type="button" className="og-tc-link" onClick={() => setConfirmingOff(true)}>
              {labels.turnOff}
            </button>
          </p>
        )
      ) : null}
      {view === "off" && status?.management === "service" ? (
        <p className="og-tc-panel-foot">{catalogText("thisComputer.existingService")}</p>
      ) : null}
    </section>
  );
}
