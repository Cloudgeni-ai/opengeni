import { Children, isValidElement, type ReactNode } from "react";

import { LogoTileSizeProvider } from "./logo-tile";
import { useWindowBarTitle } from "./window-bar-title";
import { cn } from "../lib/cn";

export { BackLink, DetailPage, type DetailBackLink } from "./detail-sheet";

/* ----------------------------------------------------------------------------
   The detail page anatomy (the decided detail pick, B). Anything you open -
   a variable set, a model account, a person, an API key, a schedule, a
   knowledge entry, a workspace - is its own page inside the content area,
   never a side sheet:

     <DetailPage back={{ label: "Variable sets", onClick }}>   "← Variable sets"
       <DetailPageHeader                                         tile, title, chips,
         leading={<LogoTile .../>} title="Production"            meta line, actions
         chips={<MetaChip>Organization</MetaChip>}
         meta={["by Maja Berg", "12 variables", "updated 3 days ago"]}
         actions={<Button>…</Button>}
         tabs={<LineTabsNav>…</LineTabsNav>}                     underline tabs
       />
       <DetailPageBody aside={<DetailAside>…</DetailAside>}>     main column +
         <DetailSection title="Variables">…</DetailSection>      quiet right card
       </DetailPageBody>
     </DetailPage>

   DetailSection, DetailFacts and DetailFooter from detail-sheet.tsx render in
   their page form inside a DetailPage.
   -------------------------------------------------------------------------- */

export interface DetailPageHeaderProps {
  /** A LogoTile or avatar. Rendered at 40px. */
  leading?: ReactNode | undefined;
  title: ReactNode;
  /** Small chips right of the title: a StatusBadge, a MetaChip ("New", "Organization"). */
  chips?: ReactNode | undefined;
  /** The meta line: "by Maja Berg · in Platform engineering · updated Sep 15". Pass parts as an array. */
  meta?: ReactNode | undefined;
  /** The page's actions: one primary or secondary button and a ⋯ menu. */
  actions?: ReactNode | undefined;
  /**
   * Keep the actions on the title's line at every width (small icon actions):
   * the title wraps instead of the actions dropping under it, and the meta
   * line runs the full width under both.
   */
  inlineActions?: boolean | undefined;
  /** An underline tab row (LineTabsNav or LineTabsList) under the header. */
  tabs?: ReactNode | undefined;
  className?: string | undefined;
}

/** Joins meta parts with a middle dot. Falsy parts are skipped. */
export function DetailMeta({ children, className }: { children: ReactNode; className?: string }) {
  // Children.toArray already drops null, undefined and booleans.
  const parts = Children.toArray(children).filter((part) => part !== "");
  return (
    <p className={cn("m-0 min-w-0 overflow-x-clip text-sm leading-5 text-og-fg-muted", className)}>
      {/* Each part sits after a gap that holds its dot. The row is shifted left
          by one gap, so a part that starts a wrapped line has its dot outside
          the clipped edge: no line starts or ends on a dangling separator. A
          part moves to the next line whole; only a part longer than the line
          wraps inside. */}
      <span className="-ml-4 flex flex-wrap">
        {parts.map((part, index) => (
          <span
            key={isValidElement(part) && part.key !== null ? part.key : index}
            className="relative ml-4 max-w-full min-w-0"
          >
            {index > 0 ? (
              <span aria-hidden="true" className="absolute top-0 -left-[0.6rem] text-og-fg-subtle">
                ·
              </span>
            ) : null}
            {part}
          </span>
        ))}
      </span>
    </p>
  );
}

export function DetailPageHeader({
  leading,
  title,
  chips,
  meta,
  actions,
  inlineActions = false,
  tabs,
  className,
}: DetailPageHeaderProps) {
  const metaLine = Array.isArray(meta) ? <DetailMeta>{meta}</DetailMeta> : meta;
  // In the macOS app the window bar ends its trail with the title too
  // ("Agents › Meeting preparation"); the page keeps its own heading, so the
  // tile, chips and meta line still read as one header.
  useWindowBarTitle(title);
  const titleBlock = (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      {/* Focusable from script only: a page opened in place moves focus to its title. */}
      <h1
        tabIndex={-1}
        data-slot="detail-page-title"
        className={cn(
          "min-w-0 text-xl leading-7 font-semibold tracking-[-0.012em] break-words text-og-fg outline-hidden",
        )}
      >
        {title}
      </h1>
      {chips}
    </div>
  );
  const leadingTile = leading ? (
    <LogoTileSizeProvider size="lg">{leading}</LogoTileSizeProvider>
  ) : null;
  if (inlineActions) {
    // Title and actions share the first row; the meta line spans under both,
    // so a narrow screen doesn't squeeze it beside the actions.
    return (
      <header data-slot="detail-page-header" className={cn("min-w-0", className)}>
        <div
          className={cn(
            "grid min-w-0 items-center gap-x-3",
            leading ? "grid-cols-[auto_minmax(0,1fr)_auto]" : "grid-cols-[minmax(0,1fr)_auto]",
          )}
        >
          {leading ? (
            <div className="row-span-2 mr-1 shrink-0 self-start">{leadingTile}</div>
          ) : null}
          <div className="min-w-0">{titleBlock}</div>
          {actions ? (
            <div data-slot="detail-page-actions" className="flex shrink-0 items-center gap-2">
              {actions}
            </div>
          ) : (
            <span />
          )}
          {metaLine ? <div className="col-span-2 mt-0.5 min-w-0">{metaLine}</div> : null}
        </div>
        {tabs ? <div className="mt-6 min-w-0">{tabs}</div> : null}
      </header>
    );
  }
  return (
    <header data-slot="detail-page-header" className={cn("min-w-0", className)}>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div className="flex min-w-0 flex-1 basis-72 items-start gap-4">
          {leading ? <div className="shrink-0">{leadingTile}</div> : null}
          <div className="min-w-0 flex-1">
            {titleBlock}
            {metaLine ? <div className="mt-0.5 min-w-0">{metaLine}</div> : null}
          </div>
        </div>
        {actions ? (
          <div
            data-slot="detail-page-actions"
            className="flex max-w-full shrink-0 items-center gap-2"
          >
            {actions}
          </div>
        ) : null}
      </div>
      {tabs ? <div className="mt-6 min-w-0">{tabs}</div> : null}
    </header>
  );
}

/**
 * The page body: one main column and an optional quiet aside card on the
 * right (Created by, Scope, Used by). The aside drops under the main column
 * below 620px of width.
 */
export function DetailPageBody({
  aside,
  children,
  className,
}: {
  aside?: ReactNode | undefined;
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <div
      data-slot="detail-page-body"
      className={cn(
        "grid min-w-0 gap-x-8 gap-y-2",
        aside ? "@[620px]/detail:grid-cols-[minmax(0,1fr)_240px]" : null,
        className,
      )}
    >
      {/* Hairlines only between visible sections, so hidden tab panels leave no stray rule. */}
      <div className="flex min-w-0 flex-col [&>*]:border-og-border [&>:not([hidden])~:not([hidden])]:border-t">
        {children}
      </div>
      {aside ? <div className="min-w-0 pt-2 @[620px]/detail:pt-8">{aside}</div> : null}
    </div>
  );
}

/**
 * The quiet metadata card: label/value items inside a hairline, on the page's
 * own background. No fill: controls in it (inputs, outline buttons) use the
 * Surface 1 fill, which in dark mode is darker than a raised card and read as
 * grey holes in grey.
 */
export function DetailAside({
  children,
  label = "Details",
  className,
}: {
  children: ReactNode;
  /** Accessible name of the card. */
  label?: string | undefined;
  className?: string | undefined;
}) {
  // A labelled section, not <aside>: the page sits inside the app's main
  // landmark, and a complementary landmark must be top level.
  return (
    <section
      aria-label={label}
      data-slot="detail-aside"
      className={cn(
        "flex min-w-0 flex-col gap-5 rounded-[14px] border border-og-border p-5 @[620px]/detail:sticky @[620px]/detail:top-6",
        className,
      )}
    >
      {children}
    </section>
  );
}

export function DetailAsideItem({
  label,
  icon,
  children,
}: {
  label: ReactNode;
  /** A 14px icon shown in a small tile before the value. */
  icon?: ReactNode | undefined;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <div className="text-xs leading-4.5 text-og-fg-muted">{label}</div>
      <div className="mt-1.5 flex min-w-0 items-start gap-2 text-sm leading-5 text-og-fg">
        {icon ? (
          <span
            aria-hidden="true"
            className="-mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] bg-og-surface-1 text-og-fg-muted [&_svg]:size-3.5"
          >
            {icon}
          </span>
        ) : null}
        <div className="min-w-0 flex-1 break-words">{children}</div>
      </div>
    </div>
  );
}
