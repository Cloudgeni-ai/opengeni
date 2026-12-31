import { LoaderCircleIcon } from "lucide-react";
import {
  createContext,
  forwardRef,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type FocusEvent,
  type ReactNode,
} from "react";
import { cn } from "../lib/cn";
import { StableLabel, stableLabels } from "../lib/stable-label";

/*
 * One card language for every moment the agent waits on the person: questions,
 * approvals and connect cards. A calm neutral surface, the decision as the
 * heading, one strong action, and buttons that stack full width when the card
 * is narrow (phone, side panel, small embed). The card never scrolls inside
 * itself; the conversation around it does.
 */

/** The card surface. A size container, so actions adapt to the card, not the window. */
export const decisionCardClass =
  "og-root @container/decision box-border min-w-0 w-full overflow-hidden rounded-og-lg border border-og-border bg-og-surface-1 text-og-fg shadow-[0_1px_2px_rgb(0_0_0/0.04),0_6px_20px_-12px_rgb(0_0_0/0.18)]";

/** Padding for the card's own sections. */
export const decisionCardPad = "px-4 @md/decision:px-5";

/**
 * How a question or an approval looks inside something that is itself the card
 * (the stack of decision cards): that card's surface, padding, type and button
 * sizes. It then fills the room it is given, and what it asks scrolls above its
 * buttons. The card around it also shows that an answer is on its way, and
 * offers what isn't an answer.
 */
export type DecisionFrame = {
  surface: string;
  pad: string;
  title: string;
  footer: string;
  button: string;
  /** The second way to approve scrolls with the text: there is no room for it at the buttons. */
  standingScrolls?: boolean | undefined;
};
const Frame = createContext<DecisionFrame | null>(null);
export const DecisionFrameProvider = Frame.Provider;
/** Null everywhere else: these cards then draw their own surface. */
export const useDecisionFrame = (): DecisionFrame | null => useContext(Frame);

/** The small square beside the heading: an app logo or an icon. */
export function DecisionMark({
  children,
  tone = "neutral",
  className,
}: {
  children: ReactNode;
  tone?: "neutral" | "danger" | "plain" | undefined;
  className?: string | undefined;
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-og-md [&_svg]:size-[18px]",
        tone === "danger"
          ? "bg-og-status-failed/10 text-og-status-failed"
          : tone === "plain"
            ? ""
            : "bg-og-fg/[0.06] text-og-fg-muted",
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * Actions row. Narrow cards stack full-width buttons with the primary on top
 * (it is the last child); wider cards put them on one line at the end.
 * A `lead` (details link, hint) sits at the start on wide cards and last on narrow ones.
 *
 * `pair` (an approval's Decline and Approve) keeps the buttons side by side
 * at every width, equal and 44 px tall, the primary (last child) on the
 * trailing side; its `lead` sits on its own line above them while the card
 * is narrow. On a wide card a long lead wraps in the room the buttons leave;
 * when the labels leave it too little, the buttons take the next line.
 *
 * `inline` (a question's Skip, Back and Next) keeps one row at every width:
 * the lead at the start, the buttons at their own width at the end. It
 * wraps only when the labels can't share the row.
 */
export function DecisionActions({
  lead,
  children,
  className,
  pair = false,
  inline = false,
}: {
  lead?: ReactNode;
  children: ReactNode;
  className?: string | undefined;
  pair?: boolean | undefined;
  inline?: boolean | undefined;
}) {
  const frame = useDecisionFrame();
  if (frame)
    return (
      <div className={cn("flex min-w-0 flex-col gap-3", className)}>
        {lead ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">{lead}</div>
        ) : null}
        {/* Two share the row evenly; of three, each takes the room its name needs. */}
        <div className="flex min-w-0 gap-2.5 [&>button]:min-w-0 [&>button]:flex-1 [&:has(>button:nth-child(3))>button]:w-auto [&:has(>button:nth-child(3))>button]:flex-auto [&:has(>button:nth-child(3))>button]:px-2.5">
          {children}
        </div>
      </div>
    );
  if (inline)
    return (
      <div
        className={cn(
          "flex min-w-0 flex-wrap items-center justify-end gap-2 [&_button]:w-auto",
          className,
        )}
        data-og-decision-inline=""
      >
        {lead ? (
          <div className="mr-auto flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">{lead}</div>
        ) : null}
        {children}
      </div>
    );
  if (pair)
    return (
      <div
        className={cn(
          "flex min-w-0 flex-col gap-2 @md/decision:flex-row @md/decision:flex-wrap @md/decision:items-center",
          className,
        )}
        data-og-decision-pair=""
      >
        {lead ? (
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 @md/decision:grow @md/decision:basis-28">
            {lead}
          </div>
        ) : null}
        <div className="grid min-w-0 auto-cols-fr grid-flow-col gap-2 @md/decision:ml-auto @md/decision:flex @md/decision:justify-end [&>button]:min-h-11 [&>button]:min-w-0 [&>button]:whitespace-normal [&>button]:text-center [&>button]:wrap-anywhere @max-md/decision:[&>button]:px-2 @md/decision:[&>button]:min-w-28">
          {children}
        </div>
      </div>
    );
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col-reverse gap-2 @md/decision:flex-row @md/decision:flex-wrap @md/decision:items-center @md/decision:justify-end",
        className,
      )}
    >
      {lead ? (
        <div className="flex min-w-0 flex-wrap items-center justify-center gap-x-3 gap-y-1 @md/decision:mr-auto @md/decision:justify-start">
          {lead}
        </div>
      ) : null}
      {children}
    </div>
  );
}

export type DecisionButtonKind = "primary" | "danger" | "secondary" | "quiet";

const buttonKinds: Record<DecisionButtonKind, string> = {
  primary: "border-transparent bg-og-fg text-og-bg hover:bg-og-fg/85 active:bg-og-fg/75",
  danger:
    "border-transparent bg-og-danger-fill text-og-danger-fg hover:bg-og-danger-fill/90 active:bg-og-danger-fill/80",
  secondary:
    "border-og-border bg-og-surface-1 text-og-fg hover:border-og-border-strong hover:bg-og-hover active:bg-og-surface-2",
  quiet: "border-transparent text-og-fg-muted hover:bg-og-hover hover:text-og-fg",
};

/** Button classes for decision actions; full width while the card is narrow. */
export function decisionButtonClass(kind: DecisionButtonKind, className?: string): string {
  return cn(
    "inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-og-md border px-4 py-2 text-og-sm font-medium whitespace-nowrap transition-[background-color,border-color,color,opacity] duration-150",
    "@md/decision:min-h-9 @md/decision:w-auto pointer-coarse:min-h-11",
    "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/45 focus-visible:ring-offset-1 focus-visible:ring-offset-og-surface-1",
    "disabled:cursor-not-allowed disabled:opacity-55",
    buttonKinds[kind],
    className,
  );
}

export type DecisionButtonProps = {
  kind?: DecisionButtonKind | undefined;
  /** Shows a spinner in place; the label stays so the button keeps its width. */
  busy?: boolean | undefined;
} & ButtonHTMLAttributes<HTMLButtonElement>;

export const DecisionButton = forwardRef<HTMLButtonElement, DecisionButtonProps>(
  function DecisionButton(
    { kind = "secondary", busy = false, className, children, type = "button", ...rest },
    ref,
  ) {
    const frame = useDecisionFrame();
    return (
      <button
        ref={ref}
        // oxlint-disable-next-line react/button-has-type -- forwarded, defaults to "button"
        type={type}
        aria-busy={busy || undefined}
        className={decisionButtonClass(kind, cn(frame?.button, className))}
        {...rest}
      >
        {busy ? (
          <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-og-tw-spin" />
        ) : null}
        {typeof children === "string" ? (
          <StableLabel>{children}</StableLabel>
        ) : (
          stableLabels(children)
        )}
      </button>
    );
  },
);

/**
 * Text cut to `lines` lines with a "Show all" toggle, shown only when the
 * text is longer than that. Measured from the rendered text, so it follows
 * the card's width and the host's font.
 *
 * `inline` keeps the toggle inside the text instead of on a line of its own:
 * a quiet "more" over the end of the last visible line (on the card's
 * surface), and "less" after the text once it is open. For running prose
 * (a question's prompt), not for preformatted values.
 */
export function ClampedText({
  children,
  lines,
  showAll,
  showLess,
  inline = false,
  className,
}: {
  children: ReactNode;
  lines: number;
  showAll: string;
  showLess: string;
  inline?: boolean | undefined;
  className?: string | undefined;
}) {
  const text = useRef<HTMLSpanElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  // The inline toggle moves between the overlay and the end of the text, so React
  // remounts it; give focus back to it after a keyboard or pointer press.
  const refocusToggle = useRef(false);
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  // The card around it scrolls, so what the person answers is there in full.
  const whole = useDecisionFrame() !== null;
  useLayoutEffect(() => {
    if (!refocusToggle.current) return;
    refocusToggle.current = false;
    toggleRef.current?.focus();
  }, [open]);
  useLayoutEffect(() => {
    const node = text.current;
    if (!node || open) return;
    const measure = () => setOverflows(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [children, open, lines]);
  // Tab can reach a link past the cut, which scrolls the clipped text to show it,
  // or one under the inline "more": open the text instead, so the link shows in
  // place and nothing stays scrolled.
  const revealFocused = (event: FocusEvent<HTMLSpanElement>) => {
    const node = text.current;
    if (!node || open || event.target === node) return;
    const target = event.target.getBoundingClientRect();
    const cover = inline ? toggleRef.current?.parentElement?.getBoundingClientRect() : undefined;
    const covered =
      cover !== undefined &&
      target.right > cover.left &&
      target.left < cover.right &&
      target.bottom > cover.top &&
      target.top < cover.bottom;
    const clipped =
      node.scrollTop > 0 || target.bottom > node.getBoundingClientRect().bottom + 1 || covered;
    if (!clipped) return;
    node.scrollTop = 0;
    setOpen(true);
  };
  if (whole) return <span className={cn("block min-w-0", className)}>{children}</span>;
  if (inline) {
    const toggle = (
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={open}
        onClick={() => {
          refocusToggle.current = true;
          setOpen((value) => !value);
        }}
        className="relative rounded-og-sm font-medium text-og-fg-muted underline decoration-og-border-strong underline-offset-4 hover:text-og-fg hover:decoration-current focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3"
        data-og-clamp-toggle=""
      >
        {open ? showLess : showAll}
      </button>
    );
    return (
      <span className="relative block min-w-0">
        <span
          ref={text}
          className={cn("block min-w-0", className)}
          onFocus={revealFocused}
          style={
            open
              ? undefined
              : {
                  display: "-webkit-box",
                  WebkitBoxOrient: "vertical",
                  WebkitLineClamp: lines,
                  overflow: "hidden",
                }
          }
          data-og-clamped={open ? undefined : String(lines)}
        >
          {children}
          {open ? <> {toggle}</> : null}
        </span>
        {overflows && !open ? (
          // Over the end of the last line, fading the text it covers.
          <span className="absolute right-0 bottom-0 bg-[linear-gradient(to_right,transparent,var(--og-color-surface-1)_1.5rem)] pl-8">
            {toggle}
          </span>
        ) : null}
      </span>
    );
  }
  return (
    <>
      <span
        ref={text}
        className={cn("block min-w-0", className)}
        onFocus={revealFocused}
        style={
          open
            ? undefined
            : {
                display: "-webkit-box",
                WebkitBoxOrient: "vertical",
                WebkitLineClamp: lines,
                overflow: "hidden",
              }
        }
        data-og-clamped={open ? undefined : String(lines)}
      >
        {children}
      </span>
      {overflows || open ? (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="mt-0.5 inline-flex min-h-8 items-center rounded-og-sm text-og-xs font-medium text-og-fg-muted underline decoration-og-border-strong underline-offset-4 hover:text-og-fg hover:decoration-current [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
          data-og-clamp-toggle=""
        >
          {open ? showLess : showAll}
        </button>
      ) : null}
    </>
  );
}
