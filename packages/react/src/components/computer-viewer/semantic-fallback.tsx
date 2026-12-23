import {
  type ComputerAction,
  type ComputerObservation,
  type InteractionSemanticNode,
  interactionControlFailureFromError,
} from "@opengeni/sdk/interaction";
import {
  CircleAlertIcon,
  KeyboardIcon,
  LoaderCircleIcon,
  LockKeyholeIcon,
  PanelsTopLeftIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { computerConnectionLabel } from "./labels";
import { isAttachedChromeGenerationLossError } from "../../lib/interaction-errors";

export function ComputerViewportFallback(props: {
  observation: ComputerObservation | null;
  machineLocked: boolean;
  controlUnavailable: boolean;
  inputAllowed: boolean;
  connectionState: string;
  error: Error | null;
  onAction: (action: ComputerAction) => void;
  onReconnect: () => void;
}) {
  const t = useOpenGeniText();
  if (props.machineLocked) {
    return (
      <div className="absolute inset-0 grid place-items-center bg-og-bg p-6">
        <div className="max-w-sm text-center">
          <LockKeyholeIcon className="mx-auto size-6 text-og-fg-muted" />
          <p className="mt-3 text-og-menu font-medium text-og-fg">
            {t("computerViewer.machineLocked")}
          </p>
          <p className="mt-1 text-og-control leading-5 text-og-fg-muted">
            {t("computerViewer.liveFramesAndInputStay")}
          </p>
        </div>
      </div>
    );
  }
  const appControls = props.observation?.target.kind === "app";
  const controlFailure = interactionControlFailureFromError(props.error);
  const interactive = semanticControls(t, props.observation)
    .filter((node) => semanticAction(node) !== null)
    .slice(0, 10);
  return (
    <div className="absolute inset-0 grid place-items-center bg-og-bg p-6">
      <div className="w-full max-w-md rounded-og-lg border border-og-border bg-og-surface-1 p-4 shadow-og-tw-lg">
        <div className="flex items-center gap-2">
          {props.error ? (
            <CircleAlertIcon className="size-4 text-og-danger" />
          ) : appControls ? (
            <PanelsTopLeftIcon className="size-4 text-og-fg-muted" />
          ) : (
            <LoaderCircleIcon className="size-4 animate-og-tw-spin text-og-fg-muted" />
          )}
          <p className="text-og-menu font-medium text-og-fg">
            {isAttachedChromeGenerationLossError(props.error)
              ? t("computerViewer.chromeReconnectedOpenAFresh")
              : !props.inputAllowed
                ? t("computerViewer.viewOnly")
                : props.controlUnavailable
                  ? t("computerViewer.desktopControlsUnavailable")
                  : props.error
                    ? t("computerViewer.liveViewDisconnected")
                    : appControls
                      ? t("computerViewer.appControls")
                      : computerConnectionLabel(t, props.connectionState)}
          </p>
        </div>
        {props.error ? (
          <p className="mt-2 text-og-control leading-5 text-og-fg-muted">
            {isAttachedChromeGenerationLossError(props.error)
              ? t("computerViewer.chromeReconnectedOpenAFresh2")
              : (controlFailure?.message ?? props.error.message)}
          </p>
        ) : null}
        {!props.inputAllowed ? (
          <p className="mt-2 text-og-control leading-5 text-og-fg-muted">
            {t("computerViewer.refreshToCheckDesktopControls")}
          </p>
        ) : null}
        {interactive.length > 0 && !props.controlUnavailable && props.inputAllowed ? (
          <div className="mt-3 border-t border-og-border pt-3">
            <p className="mb-2 text-og-xs text-og-fg-subtle">
              {t("computerViewer.appControlsRemainAvailable")}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {interactive.map((node) => (
                <button
                  key={node.ref}
                  type="button"
                  onClick={() => {
                    const action = semanticAction(node);
                    if (action) props.onAction(action);
                  }}
                  className="rounded-og-sm border border-og-border bg-og-surface-1 px-2 py-1 text-og-control text-og-fg transition hover:bg-og-surface-2"
                >
                  {node.name || node.role}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {props.error && !isAttachedChromeGenerationLossError(props.error) ? (
          <button
            type="button"
            onClick={props.onReconnect}
            className="mt-3 text-og-control font-medium og-link"
          >
            {controlFailure?.retryable === false
              ? t("computerViewer.tryAgain")
              : t("computerViewer.reconnect")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function ComputerSemanticPanel(props: {
  observation: ComputerObservation | null;
  mutating: boolean;
  controlUnavailable: boolean;
  inputAllowed: boolean;
  onAction: (action: ComputerAction) => void;
}) {
  const t = useOpenGeniText();
  const nodes = semanticControls(t, props.observation).slice(0, 100);
  return (
    <aside className="box-border max-h-[40%] w-full shrink-0 overflow-y-auto border-t border-og-border bg-og-surface-1 p-2 @xl/computer-viewer:max-h-none @xl/computer-viewer:w-64 @xl/computer-viewer:border-t-0 @xl/computer-viewer:border-l">
      <div className="mb-2 flex items-center gap-1.5 px-1 text-og-xs font-medium uppercase tracking-[0.1em] text-og-fg-subtle">
        <KeyboardIcon className="size-3" /> {t("computerViewer.appControls")}
      </div>
      {!props.inputAllowed ? (
        <p className="px-1 py-2 text-og-control leading-5 text-og-fg-muted">
          {t("computerViewer.viewOnlyRefreshToCheck")}
        </p>
      ) : props.controlUnavailable ? (
        <p className="px-1 py-2 text-og-control leading-5 text-og-fg-muted">
          {t("computerViewer.reconnectToUseAppControls")}
        </p>
      ) : null}
      {nodes.length === 0 ? (
        props.controlUnavailable ? null : (
          <p className="px-1 py-2 text-og-control leading-5 text-og-fg-muted">
            {t("computerViewer.thisViewHasNoAccessibility")}
          </p>
        )
      ) : (
        <div className="space-y-0.5">
          {nodes.map((node) => (
            <ComputerSemanticControl
              key={node.ref}
              node={node}
              mutating={props.mutating}
              onAction={props.onAction}
            />
          ))}
        </div>
      )}
    </aside>
  );
}

function ComputerSemanticControl(props: {
  node: InteractionSemanticNode;
  mutating: boolean;
  onAction: (action: ComputerAction) => void;
}) {
  const t = useOpenGeniText();
  const { node } = props;
  const editable = node.actions.includes("set_value");
  const action = semanticAction(node);
  const observedValue = semanticValue(node) ?? "";
  const [value, setValue] = useState(() => observedValue);

  useEffect(() => {
    setValue(observedValue);
  }, [node.ref, observedValue]);

  if (editable) {
    return (
      <form
        className="rounded-og-sm px-2 py-1.5 hover:bg-og-surface-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (props.mutating) return;
          props.onAction({
            type: "semantic",
            locator: { kind: "ref", ref: node.ref },
            action: "set_value",
            value,
          });
        }}
      >
        <label className="block truncate text-[10px] uppercase text-og-fg-subtle">
          {node.name || node.identifier || node.role}
        </label>
        <div className="mt-1 flex gap-1">
          <input
            value={value}
            disabled={props.mutating}
            onChange={(event) => setValue(event.currentTarget.value)}
            className="min-w-0 flex-1 rounded-og-sm border border-og-border bg-og-surface-1 px-1.5 py-1 text-og-control text-og-fg outline-hidden focus:border-og-accent"
            aria-label={t("computerViewer.setName", {
              name: node.name || node.identifier || node.role,
            })}
          />
          <button
            type="submit"
            disabled={props.mutating}
            className="rounded-og-sm border border-og-border bg-og-surface-1 px-2 text-og-control font-medium text-og-fg transition hover:bg-og-surface-2 disabled:opacity-50"
          >
            {t("computerViewer.set")}
          </button>
        </div>
      </form>
    );
  }

  return (
    <button
      type="button"
      disabled={!action || props.mutating}
      onClick={() => {
        if (action) props.onAction(action);
      }}
      className="flex w-full items-start gap-2 rounded-og-sm px-2 py-1.5 text-left transition hover:bg-og-surface-2 disabled:cursor-default disabled:hover:bg-transparent"
    >
      <span className="mt-0.5 text-[10px] uppercase text-og-fg-subtle">{node.role}</span>
      <span className="min-w-0 flex-1 truncate text-og-control text-og-fg">
        {node.name || semanticValue(node) || node.identifier || t("computerViewer.unnamedControl")}
      </span>
    </button>
  );
}

const structuralRoles = new Set([
  "frame",
  "panel",
  "section",
  "document",
  "document web",
  "static",
  "static text",
  "heading",
  "paragraph",
  "notification",
  "separator",
  "tool bar",
  "page tab list",
]);

export function semanticControls(
  t: OpenGeniText,
  observation: ComputerObservation | null,
): InteractionSemanticNode[] {
  if (observation?.semantic?.kind !== "snapshot") return [];
  const result: InteractionSemanticNode[] = [];
  const visit = (node: InteractionSemanticNode) => {
    const role = node.role.trim().toLowerCase();
    const label = node.name?.trim() || node.identifier?.trim();
    if (
      node.actions.includes("set_value") ||
      (label &&
        label.toLowerCase() !== role &&
        !structuralRoles.has(role) &&
        semanticAction(node) !== null)
    ) {
      result.push(node);
    }
    node.children?.forEach(visit);
  };
  observation.semantic.roots.forEach(visit);
  return result;
}

function semanticAction(node: InteractionSemanticNode): ComputerAction | null {
  const invoke = ["invoke", "press", "click"].some((action) => node.actions.includes(action));
  if (invoke) {
    return {
      type: "semantic",
      locator: { kind: "ref", ref: node.ref },
      action: "invoke",
    };
  }
  // A row in the background-native controls panel must never become an
  // implicit foregrounding gesture. Focus remains available through the typed
  // SDK/tool action when the caller explicitly intends to take the shared seat.
  return null;
}

function semanticValue(node: InteractionSemanticNode): string | null {
  return typeof node.value === "string" ? node.value : null;
}
