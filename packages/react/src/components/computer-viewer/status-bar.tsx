import type { ComputerSession, ComputerTarget } from "@opengeni/sdk/interaction";
import { LoaderCircleIcon, MousePointer2Icon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { computerConnectionLabel } from "./labels";

export function ComputerStatusBar(props: {
  session: ComputerSession | null;
  target: ComputerTarget | null;
  connectionState: string;
  controlUnavailable: boolean;
  inputAllowed: boolean;
  refreshing: boolean;
  showControls: boolean;
  controlCount: number;
  onToggleControls: () => void;
}) {
  const t = useOpenGeniText();
  const screen = props.target?.kind === "screen";
  return (
    <div className="flex h-8 shrink-0 items-center gap-2 border-t border-og-border bg-og-surface-1 px-2 text-og-xs text-og-fg-subtle">
      <span
        className={cn(
          "size-1.5 rounded-full",
          props.connectionState === "live" ? "bg-og-status-running" : "bg-og-fg-subtle",
        )}
      />
      <span>
        {!props.inputAllowed
          ? t("computerViewer.viewOnly")
          : props.controlUnavailable
            ? t("computerViewer.controlsUnavailable")
            : props.target?.kind === "app"
              ? t("computerViewer.appControls")
              : props.connectionState === "live"
                ? t("computerViewer.live")
                : computerConnectionLabel(t, props.connectionState)}
      </span>
      <span className="min-w-0 flex-1 truncate">
        {!props.inputAllowed
          ? t("computerViewer.refreshToCheckDesktopControls2")
          : props.controlUnavailable
            ? t("computerViewer.reconnectToUseDesktopInput")
            : screen
              ? t("computerViewer.fullScreenInputMayMove")
              : props.target?.kind === "app"
                ? props.session?.capabilities?.backgroundActions
                  ? t("computerViewer.appControlsWorkInThe")
                  : t("computerViewer.appControls")
                : props.session?.capabilities?.backgroundInput
                  ? t("computerViewer.windowClicksAndTypingStay")
                  : props.session?.capabilities?.backgroundActions
                    ? t("computerViewer.windowAppControlsWorkIn")
                    : (props.target?.kind ?? t("computerViewer.desktop"))}
      </span>
      {screen ? <MousePointer2Icon className="size-3" aria-hidden /> : null}
      {props.refreshing ? <LoaderCircleIcon className="size-3 animate-og-tw-spin" /> : null}
      {props.controlCount > 0 || props.showControls ? (
        <button
          type="button"
          onClick={props.onToggleControls}
          aria-pressed={props.showControls}
          className={cn(
            "rounded-og-md px-1.5 py-0.5 transition hover:bg-og-surface-2 hover:text-og-fg",
            props.showControls && "bg-og-surface-2 text-og-fg",
          )}
        >
          {t("computerViewer.controlsControlcount", { controlCount: props.controlCount })}
        </button>
      ) : null}
    </div>
  );
}

export function ComputerNotice(props: { icon: ReactNode; text: string; className?: string }) {
  return (
    <div
      className={cn(
        "grid h-full place-items-center bg-og-bg text-og-control text-og-fg-muted",
        props.className,
      )}
    >
      <div className="flex items-center gap-2">
        {props.icon}
        {props.text}
      </div>
    </div>
  );
}
