import type { BrowserTarget } from "@opengeni/sdk/interaction";
import { Globe2Icon, PlusIcon, XIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { BrowserChromeRow } from "./address-bar";
import { shortUrl } from "./labels";
import { ViewerIconButton } from "./toolbar";

export function BrowserTabs(props: {
  targets: BrowserTarget[];
  selectedTargetId: string | null;
  mutating: boolean;
  tabControl: boolean;
  end?: ReactNode;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onOpen: () => void;
}) {
  const t = useOpenGeniText();
  const pages = props.targets.filter((target) => target.kind === "page" || target.kind === "popup");
  const listRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const selected = listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    selected?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [props.selectedTargetId, pages.length]);
  const focusTab = (index: number) => {
    const tabs = listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]');
    if (!tabs || tabs.length === 0) return;
    tabs[(index + tabs.length) % tabs.length]?.focus();
  };
  return (
    // The row's bottom line is an inset shadow so the selected tab, painted over
    // it, joins the address row below like a real browser tab.
    <BrowserChromeRow
      end={props.end}
      className="items-end border-b-0 pt-1 shadow-[inset_0_-1px_0_var(--og-color-border)]"
    >
      <div
        ref={listRef}
        role="tablist"
        aria-label={t("browserViewer.tabs")}
        className="flex h-full min-w-0 items-end gap-px overflow-x-auto px-px overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {pages.map((target, index) => {
          const selected = target.id === props.selectedTargetId;
          const title = target.title || shortUrl(target.url) || t("browserViewer.newTab");
          return (
            <div
              key={target.id}
              className={cn(
                "group relative flex h-8 w-44 min-w-24 shrink items-center gap-1.5 rounded-t-og-md pl-2.5 pr-1 text-og-control transition-colors duration-100",
                selected
                  ? "bg-og-bg text-og-fg shadow-[0_0_0_1px_var(--og-color-border)] [clip-path:inset(-1px_-1px_0_-1px)]"
                  : "text-og-fg-muted hover:bg-og-surface-2 hover:text-og-fg",
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                title={target.url ? `${title}\n${target.url}` : title}
                onClick={() => {
                  if (!selected) props.onSelect(target.id);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowRight") focusTab(index + 1);
                  else if (event.key === "ArrowLeft") focusTab(index - 1);
                  else return;
                  event.preventDefault();
                }}
                className="flex h-full min-w-0 flex-1 items-center gap-2 text-left outline-hidden after:absolute after:inset-0 after:rounded-t-og-md focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-og-accent"
              >
                <Globe2Icon
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0",
                    selected ? "text-og-fg-muted" : "text-og-fg-subtle",
                  )}
                />
                <span className="truncate">{title}</span>
              </button>
              {props.tabControl ? (
                <button
                  type="button"
                  onClick={() => props.onClose(target.id)}
                  disabled={props.mutating}
                  className={cn(
                    "relative z-10 grid size-5 shrink-0 place-items-center rounded-og-sm text-og-fg-subtle outline-hidden transition-[opacity,background-color,color] duration-100 hover:bg-og-surface-3 hover:text-og-fg focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-og-accent disabled:opacity-30",
                    selected ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                  )}
                  aria-label={t("browserViewer.closeTitle", { title })}
                  title={t("browserViewer.closeTab")}
                >
                  <XIcon aria-hidden="true" className="size-3" />
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
      {props.tabControl ? (
        <ViewerIconButton
          label={t("browserViewer.newTab")}
          onClick={props.onOpen}
          disabled={props.mutating}
          className="mb-0.5 ml-0.5"
        >
          <PlusIcon aria-hidden="true" className="size-3.5" />
        </ViewerIconButton>
      ) : null}
    </BrowserChromeRow>
  );
}
