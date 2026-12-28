import type { ComputerTarget } from "@opengeni/sdk/interaction";
import { ChevronDownIcon, LoaderCircleIcon, MonitorIcon, PanelsTopLeftIcon } from "lucide-react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { useViewerMenuDismiss } from "../use-viewer-menu-dismiss";

export function ComputerTargetPicker(props: {
  targets: ComputerTarget[];
  selectedTargetId: string | null;
  loading: boolean;
  onSelect: (id: string) => void;
}) {
  const t = useOpenGeniText();
  const screens = props.targets.filter((target) => target.kind === "screen");
  const advancedTargets = props.targets.filter(
    (target) =>
      target.kind === "app" || (target.kind === "window" && isRenderableComputerView(target)),
  );
  const advancedRef = useViewerMenuDismiss(advancedTargets.length > 0);
  const selected = props.targets.find((target) => target.id === props.selectedTargetId);
  const choose = (id: string, restoreFocus = false) => {
    props.onSelect(id);
    if (advancedRef.current?.open) {
      advancedRef.current.removeAttribute("open");
      if (restoreFocus) advancedRef.current.querySelector("summary")?.focus();
    }
  };
  return (
    <>
      {screens.length > 1 ? (
        <select
          aria-label={t("computerViewer.screen")}
          value={selected?.kind === "screen" ? selected.id : ""}
          onChange={(event) => choose(event.currentTarget.value)}
          className="h-7 min-w-0 max-w-28 rounded-og-sm border border-og-border bg-og-surface-1 px-1.5 text-og-control text-og-fg outline-hidden focus:border-og-accent @sm/computer-viewer:max-w-40"
        >
          <option value="" disabled hidden>
            {t("computerViewer.screen")}
          </option>
          {screens.map((screen, index) => (
            <option key={screen.id} value={screen.id}>
              {screen.title || t("computerViewer.screenIndex", { index: index + 1 })}
            </option>
          ))}
        </select>
      ) : screens[0] && selected?.kind !== "screen" ? (
        <button
          type="button"
          onClick={() => choose(screens[0]!.id)}
          className="flex h-7 shrink-0 items-center gap-1.5 rounded-og-sm px-2 text-og-control text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg"
        >
          <MonitorIcon className="size-3.5" /> {t("computerViewer.fullDesktop")}
        </button>
      ) : null}
      {advancedTargets.length > 0 ? (
        <details ref={advancedRef} className="shrink-0">
          <summary
            aria-label={t("computerViewer.advancedDesktopViews")}
            title={t("computerViewer.advancedDesktopViews")}
            className="flex h-7 cursor-pointer list-none items-center gap-1.5 rounded-og-sm px-2 text-og-control text-og-fg-muted transition hover:bg-og-surface-2 hover:text-og-fg [&::-webkit-details-marker]:hidden"
          >
            <PanelsTopLeftIcon className="size-3.5" />
            <span className="hidden @sm/computer-viewer:inline">
              {t("computerViewer.advanced")}
            </span>
            <ChevronDownIcon className="size-3" />
          </summary>
          <div className="absolute right-2 top-10 z-30 flex max-h-[calc(100%-3rem)] w-64 max-w-[calc(100%-1rem)] flex-col overflow-hidden rounded-og-md border border-og-border bg-og-surface-1 p-1 shadow-og-tw-xl">
            <p className="shrink-0 px-2 py-1 text-og-xs text-og-fg-subtle">
              {t("computerViewer.appsAndWindows")}
            </p>
            <div className="min-h-0 max-h-80 overflow-y-auto overscroll-contain">
              {advancedTargets.map((target) => (
                <button
                  key={target.id}
                  type="button"
                  onClick={(event) => choose(target.id, event.detail === 0)}
                  aria-pressed={target.id === props.selectedTargetId}
                  className={cn(
                    "flex w-full min-w-0 items-center gap-2 rounded-og-sm px-2 py-1.5 text-left transition hover:bg-og-surface-2",
                    target.id === props.selectedTargetId && "bg-og-surface-2",
                  )}
                >
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-og-control text-og-fg">
                      {target.title || target.applicationId || target.kind}
                    </span>
                    <span className="block text-og-xs text-og-fg-subtle">
                      {target.kind === "app"
                        ? t("computerViewer.appControls")
                        : t("computerViewer.windowView")}
                    </span>
                  </span>
                  {target.focused ? (
                    <span
                      className="size-1.5 shrink-0 rounded-full bg-og-status-running"
                      aria-label={t("computerViewer.focused")}
                    />
                  ) : null}
                </button>
              ))}
            </div>
          </div>
        </details>
      ) : null}
      {props.loading ? (
        <LoaderCircleIcon className="size-3.5 shrink-0 animate-og-tw-spin text-og-fg-muted" />
      ) : null}
    </>
  );
}

function isRenderableComputerView(target: ComputerTarget): boolean {
  if (target.kind === "screen") return true;
  if (target.kind !== "window" || !target.bounds) return false;
  // AX exposes applications and tiny utility/menu windows as valid semantic
  // targets. Keep those available to tools, but do not present them as visual
  // desktop tabs when they cannot form a useful live view.
  return target.bounds.width >= 160 && target.bounds.height >= 90;
}

export function isComputerFrameTarget(target: ComputerTarget): boolean {
  return target.kind === "window" || target.kind === "screen";
}
