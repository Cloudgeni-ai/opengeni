import type { BrowserTarget } from "@opengeni/sdk/interaction";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BugIcon,
  Globe2Icon,
  LockIcon,
  MonitorIcon,
  RotateCwIcon,
} from "lucide-react";
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { normalizeBrowserAddress } from "../browser-input";
import { TooltipProvider } from "../tooltip";
import { BrowserConnectionBadge, ViewerIconButton } from "./toolbar";

export function BrowserAddressBar(props: {
  target: BrowserTarget | null;
  loading: boolean;
  connectionState: string;
  errorCount: number;
  diagnosticsOpen: boolean;
  onOpenComputer?: (() => void) | undefined;
  onDiagnostics?: (() => void) | undefined;
  onNavigate: (url: string) => void;
  onHistory: (direction: "back" | "forward") => Promise<void>;
  onReload: () => void;
}) {
  const t = useOpenGeniText();
  const [draft, setDraft] = useState(props.target?.url ?? "");
  const [focused, setFocused] = useState(false);
  const focusedRef = useRef(false);
  const historyPendingRef = useRef(false);
  const [historyPending, setHistoryPending] = useState(false);
  useEffect(() => {
    if (!focusedRef.current) setDraft(props.target?.url ?? "");
  }, [props.target?.id, props.target?.url]);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (historyPendingRef.current) return;
    const normalized = normalizeBrowserAddress(draft);
    if (normalized) props.onNavigate(normalized);
  };
  const navigateHistory = async (direction: "back" | "forward") => {
    if (!props.target || props.loading || historyPendingRef.current) return;
    historyPendingRef.current = true;
    setHistoryPending(true);
    try {
      await props.onHistory(direction);
    } finally {
      historyPendingRef.current = false;
      setHistoryPending(false);
    }
  };
  const secure = /^https:\/\//iu.test(props.target?.url ?? "");
  const busy = props.loading || historyPending;
  return (
    <form
      onSubmit={submit}
      aria-busy={historyPending || undefined}
      className="flex h-10 shrink-0 items-center gap-0.5 border-b border-og-border bg-og-bg px-1.5"
    >
      {(["back", "forward"] as const).map((direction) => (
        <ViewerIconButton
          key={direction}
          label={direction === "back" ? t("browserViewer.back") : t("browserViewer.forward")}
          onClick={() => void navigateHistory(direction)}
          disabled={!props.target || props.loading}
          aria-disabled={historyPending || undefined}
          className={cn(historyPending && "opacity-50")}
        >
          {direction === "back" ? (
            <ArrowLeftIcon aria-hidden="true" className="size-4" />
          ) : (
            <ArrowRightIcon aria-hidden="true" className="size-4" />
          )}
        </ViewerIconButton>
      ))}
      <ViewerIconButton
        label={t("browserViewer.reload")}
        onClick={props.onReload}
        disabled={!props.target || busy}
      >
        <RotateCwIcon aria-hidden="true" className={cn("size-3.5", busy && "animate-og-tw-spin")} />
      </ViewerIconButton>
      <div
        className={cn(
          "ml-1 flex h-7 min-w-0 flex-1 items-center gap-2 rounded-full bg-og-surface-2 px-3 transition-[background-color,box-shadow] duration-100",
          "hover:bg-og-surface-3 focus-within:bg-og-bg focus-within:shadow-[0_0_0_2px_var(--og-color-accent)] focus-within:hover:bg-og-bg",
        )}
      >
        {secure && !focused ? (
          <LockIcon aria-hidden="true" className="size-3 shrink-0 text-og-fg-subtle" />
        ) : (
          <Globe2Icon aria-hidden="true" className="size-3 shrink-0 text-og-fg-subtle" />
        )}
        <input
          value={focused ? draft : displayAddress(draft)}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => {
            focusedRef.current = true;
            setFocused(true);
            const input = event.currentTarget;
            // Show the full address, selected, as a browser's address bar does.
            requestAnimationFrame(() => input.select());
          }}
          onBlur={() => {
            focusedRef.current = false;
            setFocused(false);
            setDraft(props.target?.url ?? "");
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setDraft(props.target?.url ?? "");
              event.currentTarget.blur();
              return;
            }
            if (event.key !== "Enter") return;
            event.preventDefault();
            if (historyPendingRef.current) return;
            const normalized = normalizeBrowserAddress(draft);
            if (normalized) {
              props.onNavigate(normalized);
              event.currentTarget.blur();
            }
          }}
          disabled={!props.target}
          className="min-w-0 flex-1 bg-transparent text-og-control text-og-fg outline-hidden placeholder:text-og-fg-subtle disabled:opacity-50"
          aria-label={t("browserViewer.address")}
          spellCheck={false}
          autoComplete="off"
          placeholder={t("browserViewer.searchOrEnterAddress")}
        />
        <BrowserConnectionBadge state={props.connectionState} />
      </div>
      {props.onOpenComputer ? (
        <ViewerIconButton
          label={t("browserViewer.openThisBrowserWindowIn")}
          onClick={props.onOpenComputer}
          className="ml-1"
        >
          <MonitorIcon aria-hidden="true" className="size-3.5" />
        </ViewerIconButton>
      ) : null}
      {props.onDiagnostics ? (
        <ViewerIconButton
          label={t("browserViewer.tabDiagnostics")}
          onClick={props.onDiagnostics}
          aria-expanded={props.diagnosticsOpen}
          aria-controls="browser-diagnostics-drawer"
          pressed={props.diagnosticsOpen}
          className={cn("relative", !props.onOpenComputer && "ml-1")}
        >
          <BugIcon aria-hidden="true" className="size-3.5" />
          {props.errorCount > 0 ? (
            <span className="absolute -right-0.5 -top-0.5 grid h-3.5 min-w-3.5 place-items-center rounded-full bg-og-status-failed px-1 text-[9px] font-semibold leading-none text-og-bg">
              {props.errorCount > 99 ? "99+" : props.errorCount}
            </span>
          ) : null}
        </ViewerIconButton>
      ) : null}
    </form>
  );
}

/** An address as people read it: no scheme, no trailing slash. */
function displayAddress(url: string): string {
  return url.replace(/^https?:\/\/(?:www\.)?/iu, "").replace(/\/$/u, "");
}

/** The tab row or a bare header row, with the host's actions at its end. */
export function BrowserChromeRow(props: {
  children?: ReactNode;
  end?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex h-10 shrink-0 items-center gap-1 border-b border-og-border bg-og-surface-1 pl-1.5 pr-1.5",
        props.className,
      )}
    >
      {props.children}
      {props.end ? (
        <div className="ml-auto flex shrink-0 items-center gap-0.5 self-center pl-2">
          {props.end}
        </div>
      ) : null}
    </div>
  );
}

/** The viewer's root outside the live browser: loading and empty states. */
export function BrowserFrame(props: {
  className?: string | undefined;
  toolbarEnd?: ReactNode;
  children: ReactNode;
}) {
  return (
    <TooltipProvider delayDuration={400}>
      <div
        className={cn(
          "og-root flex h-full min-h-0 flex-col overflow-hidden bg-og-bg",
          props.className,
        )}
      >
        {props.toolbarEnd ? <BrowserChromeRow end={props.toolbarEnd} /> : null}
        <div className="grid min-h-0 flex-1 place-items-center p-6">{props.children}</div>
      </div>
    </TooltipProvider>
  );
}
