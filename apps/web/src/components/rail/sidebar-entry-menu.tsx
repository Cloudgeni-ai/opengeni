// The menu every sidebar entry opens on right-click, control-click, the menu
// key or Shift+F10, and a long press on touch screens, in place of the
// browser's (or the desktop app's) own link menu: Open in new tab in a
// browser, Remove from sidebar, and Customize sidebar. On touch screens,
// where rows can't be dragged (and tabs aren't at hand), it moves the entry
// up or down instead of opening a tab.
import { useNavigate } from "@tanstack/react-router";
import { useRef, useState, type ReactNode } from "react";

import { useRail } from "@opengeni/react/app/components/rail/rail-context";
import { desktopBridge } from "@opengeni/react/app/lib/desktop";
import { cn } from "@opengeni/react/app/lib/utils";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@opengeni/react/ui/context-menu";

/** Whether the person is on a touch screen, where rows don't drag. */
function coarsePointer(): boolean {
  try {
    return window.matchMedia("(pointer: coarse)").matches;
  } catch {
    return false;
  }
}

export function SidebarEntryMenu({
  children,
  entry,
  onRemove,
  removeLabel = "Remove from sidebar",
  onMoveUp,
  onMoveDown,
  className,
}: {
  children: ReactNode;
  /** The entry's key, for tests and the drag rows (`data-sidebar-entry`). */
  entry: string;
  /** Absent for entries that always stay ("New session"). */
  onRemove?: (() => void) | undefined;
  removeLabel?: string | undefined;
  onMoveUp?: (() => void) | undefined;
  onMoveDown?: (() => void) | undefined;
  className?: string | undefined;
}) {
  const navigate = useNavigate();
  const rail = useRail();
  // The link the menu was opened on (a list holds several), if any.
  const target = useRef<HTMLAnchorElement | null>(null);
  // What the menu offers, read as it opens: the row's link and the pointer.
  const [opened, setOpened] = useState<{ href: string | null; touch: boolean }>({
    href: null,
    touch: false,
  });
  // Opengeni links open in the surface in use: the desktop app has no tabs.
  const newTab = opened.href && !desktopBridge && !opened.touch ? opened.href : null;
  const moves = opened.touch && (onMoveUp || onMoveDown);
  return (
    <ContextMenu
      onOpenChange={(next) => {
        if (!next) return;
        setOpened({ href: target.current?.href ?? null, touch: coarsePointer() });
      }}
    >
      <ContextMenuTrigger asChild>
        <div
          data-sidebar-entry={entry}
          onContextMenu={(event) => {
            const link =
              event.target instanceof Element
                ? event.target.closest<HTMLAnchorElement>("a[href]")
                : null;
            // The link under the pointer, else the row's only link.
            const links = event.currentTarget.querySelectorAll<HTMLAnchorElement>("a[href]");
            target.current =
              link && event.currentTarget.contains(link)
                ? link
                : links.length === 1
                  ? links[0]!
                  : null;
          }}
          // A long press opens this menu, not the phone's own link preview.
          className={cn("[-webkit-touch-callout:none]", className)}
        >
          {children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-44" data-sidebar-entry-menu={entry}>
        {newTab ? (
          <ContextMenuItem onSelect={() => window.open(newTab, "_blank", "noopener")}>
            Open in new tab
          </ContextMenuItem>
        ) : null}
        {opened.touch && onMoveUp ? (
          <ContextMenuItem onSelect={onMoveUp}>Move up</ContextMenuItem>
        ) : null}
        {opened.touch && onMoveDown ? (
          <ContextMenuItem onSelect={onMoveDown}>Move down</ContextMenuItem>
        ) : null}
        {onRemove ? <ContextMenuItem onSelect={onRemove}>{removeLabel}</ContextMenuItem> : null}
        {newTab || onRemove || moves ? <ContextMenuSeparator /> : null}
        <ContextMenuItem
          onSelect={() => {
            rail.setDrawerOpen(false);
            void navigate({
              to: "/workspaces/$workspaceId/sidebar",
              params: { workspaceId: rail.workspaceId },
            });
          }}
        >
          Customize sidebar
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}
