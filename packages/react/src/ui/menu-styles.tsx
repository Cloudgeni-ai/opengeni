/* ----------------------------------------------------------------------------
   The one menu spec (DESIGN.md section 4, "Menus and popovers").

   Every dropdown, picker, context menu and popover draws the same surface and
   the same rows: the Radix primitives in `dropdown-menu.tsx` and
   `context-menu.tsx` use these, and hand-built popovers (the select menu, the
   composer panels, the agents pill) reuse them so nothing drifts. The older SDK components keep
   a mirror in `src/lib/menu-styles.ts`; change both together.
   -------------------------------------------------------------------------- */

/** The panel: `surface`, 1px hairline, 16px radius, shadow-og-tw-md, 6px inset. */
export const MENU_SURFACE_CLASS =
  "rounded-og-tw-2xl border border-og-border bg-og-surface-1 p-1.5 text-og-fg shadow-og-md";

/**
 * Keeps a submenu on screen when neither side of its row has room, as on a
 * phone: it moves over the row by the width that doesn't fit.
 */
export const SUBMENU_FIT_CLASS =
  "data-[side=right]:[translate:min(0px,calc(var(--radix-dropdown-menu-content-available-width)-100%))] data-[side=left]:[translate:max(0px,calc(100%-var(--radix-dropdown-menu-content-available-width)))]";

/**
 * One row: 32px (44px on coarse pointers), 10px radius, 16px icons in
 * `fg-muted`, a 14/400 `fg` label. Highlight and disabled states come from
 * `MENU_ITEM_STATE_CLASS` (Radix items) or `MENU_BUTTON_STATE_CLASS` (buttons).
 */
export const MENU_ITEM_BASE_CLASS =
  "relative flex min-h-8 w-full min-w-0 cursor-default items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-left text-sm font-normal text-og-fg outline-hidden select-none transition-colors duration-[120ms] pointer-coarse:min-h-11 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-og-fg-muted";

/** Radix menu items: hover and keyboard focus take the `hover` wash; disabled is 50%. */
export const MENU_ITEM_STATE_CLASS =
  "focus:bg-og-hover data-[highlighted]:bg-og-hover data-[state=open]:bg-og-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[variant=destructive]:text-og-danger data-[variant=destructive]:focus:bg-og-danger/10 data-[variant=destructive]:*:[svg]:text-og-danger!";

export const MENU_ITEM_CLASS = `${MENU_ITEM_BASE_CLASS} ${MENU_ITEM_STATE_CLASS}`;

/** The same row as a plain button inside a hand-built popover. */
export const MENU_BUTTON_STATE_CLASS =
  "cursor-pointer hover:bg-og-hover focus-visible:bg-og-hover focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-og-accent/55 disabled:pointer-events-none disabled:opacity-50";

export const MENU_BUTTON_CLASS = `${MENU_ITEM_BASE_CLASS} ${MENU_BUTTON_STATE_CLASS}`;

/** A group heading inside a menu: 12/500 `fg-muted`, sentence case. */
export const MENU_LABEL_CLASS = "px-2.5 pt-2 pb-1 text-xs leading-4.5 font-medium text-og-fg-muted";

/** The hairline between groups, inside the panel's 6px inset. */
export const MENU_SEPARATOR_CLASS = "my-1.5 h-px shrink-0 bg-og-border";

/** Right-side meta on a row (counts, the current value): 12px `fg-muted`. */
export const MENU_META_CLASS = "ml-auto shrink-0 text-xs text-og-fg-muted tabular-nums";

/** The selected option's mark, always on the right, in a reserved 16px slot. */
export const MENU_CHECK_CLASS = "size-4 shrink-0 text-og-fg";
export const MENU_CHECK_SLOT_CLASS = "ml-auto flex size-4 shrink-0 items-center justify-center";

/** "Opens a submenu" chevron on the right. */
export const MENU_CHEVRON_CLASS = "size-4 shrink-0 text-og-fg-muted";

/** A plain sentence inside a menu (empty, loading, unavailable). Never a box. */
export const MENU_NOTE_CLASS = "px-2.5 py-2 text-sm leading-5 text-og-fg-muted";

/** Drill-in header: back button, then the submenu's title, over a hairline. */
export const MENU_BACK_HEADER_CLASS =
  "mb-1.5 flex min-h-9 shrink-0 items-center gap-1 border-b border-og-border pb-1.5";

export const MENU_BACK_BUTTON_CLASS =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-[10px] text-og-fg-muted transition-colors duration-[120ms] hover:bg-og-hover hover:text-og-fg focus-visible:outline-2 focus-visible:-outline-offset-2! focus-visible:outline-og-accent/55 pointer-coarse:size-11";
