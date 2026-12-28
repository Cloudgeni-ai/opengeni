import {
  type BrowserAction,
  type InteractionSemanticNode,
  interactionControlFailureFromError,
} from "@opengeni/sdk/interaction";
import {
  CircleAlertIcon,
  LoaderCircleIcon,
  RotateCwIcon,
  WifiOffIcon,
  ZapIcon,
} from "lucide-react";
import type { BrowserFrameStreamFailure } from "../../hooks/use-browser-frame-stream";
import type { useBrowserSession } from "../../hooks/use-browser-session";
import { cn } from "../../lib/cn";
import {
  isNonRetryableInteractionError,
  isSourcePlacementElsewhereError,
} from "../../lib/interaction-errors";
import { useOpenGeniText } from "../../messages/runtime";
import { browserFailureText, errorReference } from "./failure-text";
import { BrowserNotice, browserConnectionLabel } from "./labels";

export function SemanticBrowserFallback(props: {
  observation: ReturnType<typeof useBrowserSession>["observation"];
  connectionState: string;
  supportsLiveFrames: boolean;
  error: Error | null;
  streamFailure: BrowserFrameStreamFailure | null;
  streamError: Error | null;
  controlUnavailable: boolean;
  onAction: (action: BrowserAction) => void;
  onReconnect: () => void;
  reconnectLabel?: string | undefined;
  reconnectMessage?: string | undefined;
}) {
  const t = useOpenGeniText();
  const { controlUnavailable, streamFailure } = props;
  const cause = props.error ?? (streamFailure ? props.streamError : null);
  const controlFailure = interactionControlFailureFromError(cause);
  const elsewhere = isSourcePlacementElsewhereError(cause, "browser_session");
  const generationLoss = Boolean(props.reconnectMessage);
  const nodes = semanticNodes(
    props.observation?.semantic?.kind === "snapshot" ? props.observation.semantic.roots : [],
  );
  const interactive = nodes.filter((node) => node.actions.includes("click")).slice(0, 8);
  // A few quick retries read as connecting; only a longer outage gets a panel.
  const longOutage = streamFailure?.retrying === true && streamFailure.attempts >= 3;
  const failed = Boolean(props.error) || longOutage;
  const semantic = props.connectionState === "semantic" && !failed;
  const pageControls =
    interactive.length > 0 && !controlUnavailable ? (
      <div className="mt-4 border-t border-og-border pt-3 text-left">
        <p className="mb-2 text-og-xs text-og-fg-subtle">
          {props.supportsLiveFrames
            ? t("browserViewer.pageControlsRemainAvailable")
            : t("browserViewer.availablePageControls")}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {interactive.map((node) => (
            <button
              key={node.ref}
              type="button"
              onClick={() =>
                props.onAction({
                  type: "click",
                  locator: { kind: "ref", ref: node.ref },
                })
              }
              className="rounded-og-sm border border-og-border bg-og-bg px-2 py-1 text-og-control text-og-fg transition-colors hover:bg-og-surface-2"
            >
              {node.name || node.role}
            </button>
          ))}
        </div>
      </div>
    ) : null;
  if (!failed && !semantic) {
    return (
      <div className="absolute inset-0 grid place-items-center bg-og-surface-1 p-6">
        <div className="w-full max-w-sm text-center">
          <BrowserNotice
            icon={<LoaderCircleIcon aria-hidden="true" className="size-4 animate-og-tw-spin" />}
            text={browserConnectionLabel(t, props.connectionState)}
          />
          {pageControls}
        </div>
      </div>
    );
  }
  const reference = streamFailure?.reference ?? controlFailure?.requestId ?? errorReference(cause);
  const title = generationLoss
    ? t("browserViewer.chromeReconnectedOpenAFresh")
    : semantic
      ? t("browserViewer.semanticBrowser")
      : controlUnavailable
        ? t("browserViewer.browserControlsUnavailable")
        : longOutage
          ? t("browserViewer.cantReachTheBrowser")
          : props.supportsLiveFrames
            ? t("browserViewer.liveViewDisconnected")
            : t("browserViewer.browserUnavailable");
  const detail = generationLoss
    ? props.reconnectMessage
    : semantic
      ? null
      : elsewhere
        ? t("browserViewer.chatIsOnAnotherComputer")
        : browserFailureText(t, cause, streamFailure);
  // Only claim an automatic retry when one runs: the live view's own retry, or
  // inventory polling, which stops on a non-retryable control error.
  const retrying =
    longOutage || (controlUnavailable && !generationLoss && !isNonRetryableInteractionError(cause));
  return (
    <div className="absolute inset-0 grid place-items-center overflow-y-auto bg-og-surface-1 p-6">
      <div role={failed ? "alert" : "status"} className="w-full max-w-sm text-center">
        <span
          className={cn(
            "mx-auto grid size-10 place-items-center rounded-full border border-og-border bg-og-bg",
            failed && !retrying ? "text-og-status-failed" : "text-og-fg-muted",
          )}
        >
          {semantic ? (
            <ZapIcon aria-hidden="true" className="size-4.5" />
          ) : retrying ? (
            <WifiOffIcon aria-hidden="true" className="size-4.5" />
          ) : (
            <CircleAlertIcon aria-hidden="true" className="size-4.5" />
          )}
        </span>
        <p className="mt-3 text-og-menu font-medium text-og-fg">{title}</p>
        {detail ? (
          <p className="mt-1 text-og-control leading-5 text-og-fg-muted">
            {detail}
            {retrying ? <> {t("browserViewer.retryingAutomatically")}</> : null}
          </p>
        ) : null}
        {failed && (!generationLoss || props.reconnectLabel) ? (
          <button
            type="button"
            onClick={props.onReconnect}
            className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-og-sm border border-og-border bg-og-bg px-3 text-og-control font-medium text-og-fg transition-colors hover:bg-og-surface-2"
          >
            <RotateCwIcon aria-hidden="true" className="size-3.5 text-og-fg-muted" />
            {props.reconnectLabel ??
              (retrying
                ? t("browserViewer.tryNow")
                : controlFailure?.retryable === false || streamFailure?.kind === "refused"
                  ? t("browserViewer.tryAgain")
                  : t("browserViewer.reconnect"))}
          </button>
        ) : null}
        {failed && reference ? (
          <p className="mt-3 select-all truncate font-og-mono text-[10px] text-og-fg-subtle">
            {t("browserViewer.referenceValue", { reference })}
          </p>
        ) : null}
        {pageControls}
      </div>
    </div>
  );
}

function semanticNodes(roots: readonly InteractionSemanticNode[]): InteractionSemanticNode[] {
  const result: InteractionSemanticNode[] = [];
  const stack = [...roots].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    result.push(node);
    if (node.children) stack.push(...[...node.children].reverse());
  }
  return result;
}
