// A "…" menu row that holds its own control, shared by the chat header.
import { useLayoutEffect, useRef, useState, type ReactNode, type SyntheticEvent } from "react";

import { DropdownMenuItem } from "../../../ui/dropdown-menu";
import { cn } from "../../lib/utils";

/**
 * A "…" row that holds its own control (the account picker, who can see the
 * chat): a real menu item, so arrow keys reach it, and choosing it (Enter or
 * a click anywhere on the row) opens that control. Radix menus keep Tab to
 * themselves, so a plain control in a row would be out of the keyboard's reach.
 * When the control's own menu closes, focus comes back to the row, where the
 * arrow keys work again (Radix moves among items only from an item itself).
 * The control's own menu and dialogs are portaled, but React still bubbles
 * their events through this row; those never reach the row, so they can't
 * select it again or pull focus out of the open menu.
 */
export function MenuControlRow({
  className,
  children,
  ...props
}: { className?: string | undefined; children: ReactNode } & Record<`data-${string}`, string>) {
  const row = useRef<HTMLDivElement | null>(null);
  // With nothing to open (a read-only label, a placeholder while loading, a
  // control busy with its own work) the row is inert and the arrow keys skip
  // it. It stays the same element, so the control inside never remounts.
  const [hasControl, setHasControl] = useState(true);
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return;
    const check = () => setHasControl(Boolean(element.querySelector("button:not([disabled])")));
    check();
    const observer = new MutationObserver(check);
    observer.observe(element, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["disabled"],
    });
    return () => observer.disconnect();
  }, []);
  return (
    <DropdownMenuItem
      ref={row}
      disabled={!hasControl}
      className={cn(
        "gap-2 data-[disabled]:pointer-events-auto data-[disabled]:opacity-100",
        className,
      )}
      onSelect={(event) => {
        // The menu stays open; the row's control opens over it.
        event.preventDefault();
        const control = row.current?.querySelector<HTMLElement>("button:not([disabled])");
        // A menu trigger opens on ArrowDown (and stays open if it already is).
        control?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
        );
      }}
      onFocusCapture={(event) => {
        // The control's menu closed and gave focus back to its trigger.
        const target = event.target;
        if (
          target !== event.currentTarget &&
          target instanceof HTMLElement &&
          // Only the row's own trigger, never the control's portaled menu.
          event.currentTarget.contains(target) &&
          target.getAttribute("aria-expanded") !== "true"
        )
          row.current?.focus();
      }}
      {...props}
    >
      <div
        className="contents"
        onClick={stopPortaled}
        // Not pointerdown: ⋯ hears it on the document to tell an outside tap.
        onPointerUp={stopPortaled}
        onPointerMove={stopPortaled}
        onPointerLeave={stopPortaled}
        onKeyDown={stopPortaled}
      >
        {children}
      </div>
    </DropdownMenuItem>
  );
}

/** Stops an event that bubbled here through React from a portal (it isn't in this element's DOM). */
function stopPortaled(event: SyntheticEvent<HTMLElement>) {
  if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target))
    event.stopPropagation();
}
