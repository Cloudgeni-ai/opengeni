import { ChevronLeftIcon } from "lucide-react";
import {
  lazy,
  useState,
  type ComponentType,
  type ReactNode,
  forwardRef,
  type ComponentPropsWithoutRef,
} from "react";

import { MENU_BACK_BUTTON_CLASS, MENU_BACK_HEADER_CLASS, MENU_SURFACE_CLASS } from "./menu-styles";
import { cn } from "../lib/cn";

/**
 * One shell for the composer "+" menu and its drill-ins, regardless of the
 * kind of resource: the app's one menu surface at a fixed width.
 */
export const COMPOSER_MENU_PANEL_CLASS = cn(
  "flex w-[min(24rem,calc(100vw-1.5rem))] max-h-[min(32rem,var(--radix-dropdown-menu-content-available-height))] flex-col overflow-hidden",
  MENU_SURFACE_CLASS,
);

/** The back control of every drill-in header. */
export const MenuBackButton = /* @__PURE__ */ forwardRef<
  HTMLButtonElement,
  Omit<ComponentPropsWithoutRef<"button">, "children"> & { label?: string }
>(function MenuBackButton({ label = "Back", className, ...props }, ref) {
  return (
    <button
      type="button"
      aria-label={label}
      className={cn(MENU_BACK_BUTTON_CLASS, className)}
      ref={ref}
      {...props}
    >
      <ChevronLeftIcon aria-hidden="true" className="size-4" />
    </button>
  );
});

/** A drill-in's header: back, the submenu's title, optional trailing control. */
export function ComposerMenuHeader(props: {
  title: string;
  leading?: ReactNode | undefined;
  trailing?: ReactNode | undefined;
}) {
  return (
    <div className={cn(MENU_BACK_HEADER_CLASS, !props.leading && "pl-2.5")}>
      {props.leading}
      {/* A menu may only contain menu items: the title stays visual text there. */}
      <h2 role="none" className="min-w-0 flex-1 truncate text-sm font-medium text-og-fg">
        {props.title}
      </h2>
      {props.trailing}
    </div>
  );
}

/** Visual-only form for a row that already owns the accessible toggle action. */
export function ComposerMenuSwitchIndicator({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex h-4 w-7 shrink-0 items-center rounded-full border p-px transition-colors",
        checked
          ? "border-og-primary-border bg-og-primary"
          : "border-transparent bg-og-switch-track",
      )}
    >
      <span
        className={cn(
          "size-3 rounded-full shadow-og-tw-sm transition-transform",
          checked ? "translate-x-3 bg-og-primary-fg" : "bg-og-switch-thumb",
        )}
      />
    </span>
  );
}

export function ComposerMenuSwitch(props: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean | undefined;
  locked?: boolean | undefined;
  className?: string | undefined;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={props.label}
      aria-checked={props.checked}
      aria-disabled={props.locked || props.disabled || undefined}
      disabled={props.disabled}
      className={cn(
        "inline-flex size-9 shrink-0 items-center justify-end rounded-og-md outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent disabled:cursor-not-allowed disabled:opacity-50 pointer-coarse:size-11",
        props.locked ? "cursor-default" : "cursor-pointer",
        props.className,
      )}
      onClick={() => {
        if (!props.disabled && !props.locked) props.onCheckedChange(!props.checked);
      }}
    >
      <ComposerMenuSwitchIndicator checked={props.checked} />
    </button>
  );
}

/**
 * Rows still loading inside a composer menu: the same height as the rows they
 * stand for, so the menu opens at its final size and nothing jumps when they
 * arrive. Never a "Loading…" sentence inside an action menu.
 */
export function ComposerMenuRowsSkeleton({
  rows = 3,
  label,
  size = "row",
}: {
  rows?: number | undefined;
  /** Announced to screen readers ("Loading connectors"). */
  label: string;
  /**
   * `row`: 32px menu rows; `connector`: the connector list's rows, taller on
   * touch; `tile`: 56px rows with a tile and a second line.
   */
  size?: "row" | "connector" | "tile" | undefined;
}) {
  return (
    <div role="status" aria-label={label} className="flex flex-col">
      {Array.from({ length: rows }, (_, index) => (
        <div
          key={index}
          aria-hidden="true"
          className={cn(
            "flex items-center px-2.5",
            size === "connector" ? "gap-2.5" : "gap-3",
            size === "tile"
              ? "min-h-14 py-1.5"
              : size === "connector"
                ? "h-9 pointer-coarse:h-11"
                : "h-8",
          )}
        >
          <span
            className={cn(
              "shrink-0 animate-og-skeleton bg-og-surface-2",
              size === "tile"
                ? "size-8 rounded-og-lg"
                : size === "connector"
                  ? "size-5 rounded-[5px]"
                  : "size-4 rounded-og-md",
            )}
          />
          <span className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span
              className="h-2.5 animate-og-skeleton rounded-og-md bg-og-surface-2"
              style={{ width: `${[58, 44, 66, 50][index % 4]}%` }}
            />
            {size === "tile" ? (
              <span className="h-2 w-1/3 animate-og-skeleton rounded-og-md bg-og-surface-2" />
            ) : null}
          </span>
        </div>
      ))}
    </div>
  );
}

const composerMenuPreloads = new Set<() => Promise<unknown>>();

/**
 * A composer drill-in whose body loads on demand registers its loader here.
 * Registering loads nothing; the composer warms every registered drill-in
 * when "+" is hovered, focused or idle, so opening one never waits on code.
 */
export function registerComposerMenuPreload(load: () => Promise<unknown>): void {
  composerMenuPreloads.add(load);
}

export function preloadComposerMenuPanels(): void {
  for (const load of composerMenuPreloads) void load().catch(() => undefined);
}

/**
 * `React.lazy` that renders straight away once its code is loaded. Plain lazy
 * suspends for a frame on its first render even when the module is already
 * cached, which flashes the loading rows and resizes the menu. The loader is
 * registered as a composer drill-in preload. Keep a Suspense boundary around
 * it for the cold case.
 */
export function lazyComposerPanel<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  let loaded: ComponentType<P> | null = null;
  const loadOnce = () =>
    load().then((component) => {
      loaded = component;
      return component;
    });
  const Lazy = lazy(() => loadOnce().then((component) => ({ default: component })));
  registerComposerMenuPreload(loadOnce);
  function ComposerPanel(props: P) {
    // Decided once per mount, so a panel never swaps implementations while open.
    const [Ready] = useState<ComponentType<P> | null>(() => loaded);
    const Component = (Ready ?? Lazy) as ComponentType<P>;
    return <Component {...props} />;
  }
  return ComposerPanel;
}
