import { useImageLoadRecovery } from "../lib/image-load-recovery";
import { CameraIcon, CameraOffIcon, CheckIcon, ChevronRightIcon, CopyIcon } from "lucide-react";
import { useToolDetails, useToolRowsHere } from "./tool-details";
import { isStaticToolRow } from "./tool-rows";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useTimelineSearchReveal } from "../components/timeline-search";
import { cn } from "../lib/cn";
import { copyTextToClipboard } from "../lib/clipboard";
import { stringifyPayload } from "../lib/format";
import { redactPayload } from "./credential-redaction";
import { SecretRefText } from "../components/secret-ref-chip";
import { useForcedDefaultOpen } from "./disclosure-context";
import { useLightboxOptional } from "./screenshot-lightbox";
import type { ToolCallTruncation, ToolOutputPreview } from "./types";
import { useOpenGeniText } from "../messages/runtime";
import { ShimmerText } from "./shimmer-text";
import { displayImageSrc } from "../lib/content-hosting";

/* ----------------------------------------------------------------------------
   Shared timeline primitives

   The restraint layer. One disclosure shape every tool renderer reuses, so the
   rail reads as a calm, aligned column: a chevron, a tinted icon, a title, an
   optional muted preview, and — at most — ONE quiet right-aligned signal
   (a settle chip). Compact by default; the body only mounts when expanded.

   CHIP DOCTRINE (closed set — do not extend):
   The right gutter carries at most ONE terse status token per row, and COLOR is
   spent only on the exception. Success is the default, so it never earns a hue:
   a settled-ok chip is bare muted text (or nothing). The colored dot is reserved
   for failure alone. In-flight state is NOT a gutter chip — the shimmering title
   carries it, so a running row has a clean right edge (no detached pulse badge).
   There is no bordered/filled pill. Anything narrative (a session id, "approval
   rejected", "malformed V4A") belongs in the muted preview line, never the gutter.

     ok       a settled success      quiet muted text ("0", "done") — no dot
     bad      a settled failure      red dot + red text ("exit 6") — the one hue
     muted    quiet metadata         subtle text ("session 3")
   -------------------------------------------------------------------------- */

const ToolOutputPreviewContext = createContext<ToolOutputPreview | null>(null);

/**
 * Marks a tool row whose output is a bounded preview. The row's disclosure
 * reads the exact output when it opens and shows it once it lands; until then
 * the body says it is loading, and a failed read says it is a preview.
 */
export function ToolOutputPreviewProvider({
  value,
  children,
}: {
  value: ToolOutputPreview | null;
  children: ReactNode;
}) {
  return (
    <ToolOutputPreviewContext.Provider value={value}>{children}</ToolOutputPreviewContext.Provider>
  );
}

/**
 * A subtle settle signal — see the CHIP DOCTRINE above. The closed tone set.
 * `"interrupted"` is a calm neutral tone for cancelled items — no dot, same
 * quiet weight as `"muted"`, but semantically distinct from metadata.
 */
export type DisclosureChip = {
  tone: "ok" | "bad" | "muted" | "interrupted";
  text: string;
};

const ToolCallTruncationContext = createContext<ToolCallTruncation | null>(null);

export function ToolCallTruncationProvider({
  value,
  children,
}: {
  value: ToolCallTruncation | null;
  children: ReactNode;
}) {
  return (
    <ToolCallTruncationContext.Provider value={value}>
      {children}
    </ToolCallTruncationContext.Provider>
  );
}

export type ActivityDisclosureProps = {
  /** Override the rolling preview; null keeps rapidly streaming details out of the header. */
  compactPreview?: ReactNode;
  icon: ReactNode;
  /** Icon tint. Defaults to the muted foreground; renderers pass accent/failed. */
  iconTone?: "accent" | "failed" | "running" | "muted" | undefined;
  title: ReactNode;
  /** Render the title in the mono face (commands, paths). */
  titleMono?: boolean | undefined;
  /** Shimmer the title while the tool is in-flight. */
  running?: boolean | undefined;
  /**
   * Quiet single-line secondary text (truncated). It is detail-on-demand: hidden
   * when a media preview is set, AND hidden once the row is expanded (the body
   * then owns the detail), so a stat/path never appears twice at once.
   */
  preview?: ReactNode | undefined;
  /**
   * The preview says how the call ended ("You declined this"), so it is never
   * cut: it stays beside the title when both fit, else takes its own line.
   */
  outcomePreview?: boolean | undefined;
  /** A small inline media preview (a screenshot thumbnail) shown in place of `preview`. */
  media?: ReactNode | undefined;
  /** At most one quiet settle chip, right-aligned to the gutter. */
  chip?: DisclosureChip | undefined;
  /**
   * When true the row carries the standard failure affordance: the icon is tinted
   * red and a "failed" bad-chip appears in the right gutter (unless an explicit
   * `chip` is already supplied — the caller's chip wins). Output is still visible
   * on expand; this is a quiet status signal, not a blocking banner.
   *
   * Renderers should pass `failed={item.status === "failed"}` on their settled
   * (non-running) paths so any tool with a failed status shows a consistent
   * affordance without each renderer having to duplicate the logic.
   */
  failed?: boolean | undefined;
  /**
   * When true the row carries a calm "interrupted" affordance: the icon stays
   * muted (no red) and a quiet "interrupted" chip appears in the right gutter
   * (unless an explicit `chip` is already supplied — the caller's chip wins).
   * This is the cancelled-status analogue of `failed`, but deliberately calm
   * and neutral — it is NOT an error; the user chose to stop.
   *
   * Renderers should pass `cancelled={item.status === "cancelled"}` so any
   * in-flight item that was interrupted on turn.cancelled reads consistently.
   * `cancelled` is ignored when `failed` is also true (failure takes precedence).
   */
  cancelled?: boolean | undefined;
  /**
   * When false the row is a static line (no expand affordance). Under
   * `OpenGeniProvider` `toolRows="static"` every tool-call row is static
   * unless it can open and shows a failure, or opens by default.
   */
  expandable?: boolean | undefined;
  /** Seed this individual disclosure open; user interaction still owns it afterwards. */
  defaultOpen?: boolean | undefined;
  children?: ReactNode | undefined;
};

const ICON_TONE: Record<NonNullable<ActivityDisclosureProps["iconTone"]>, string> = {
  accent: "text-og-accent",
  failed: "text-og-status-failed",
  running: "text-og-status-running",
  muted: "text-og-fg-subtle",
};

/**
 * The one disclosure row shape every activity row reuses (tool calls, reasoning,
 * sandbox ops): a chevron, a tinted icon, a title, an optional muted preview or
 * inline media, and at most one right-gutter settle chip. Compact by default;
 * the body mounts only when expanded.
 */
export const CompactActivityContext = createContext(false);

export function ActivityDisclosure({
  icon,
  iconTone: iconToneProp = "muted",
  title,
  titleMono,
  running,
  preview,
  compactPreview,
  outcomePreview,
  media,
  chip: chipProp,
  failed,
  cancelled,
  expandable = true,
  defaultOpen,
  children,
}: ActivityDisclosureProps) {
  const t = useOpenGeniText();
  // `failed` takes precedence over `cancelled` when both are set (shouldn't happen, but be safe).
  // When `failed` is set the icon goes red and a "failed" chip appears in the
  // gutter — unless the caller already supplied an explicit chip (their chip wins,
  // e.g. an exit-code chip that is more informative than a bare "failed" label).
  // When `cancelled` is set (and not failed) the icon stays muted and a calm
  // "interrupted" chip appears — no red, just a quiet neutral signal.
  const iconTone = failed && iconToneProp === "muted" ? "failed" : iconToneProp;
  const chip =
    chipProp ??
    (failed
      ? ({ tone: "bad", text: t("timeline.chip.failed") } satisfies DisclosureChip)
      : cancelled
        ? ({ tone: "interrupted", text: t("timeline.chip.interrupted") } satisfies DisclosureChip)
        : undefined);
  // The embedder may keep tool-call rows static (`toolRows="static"`). A row
  // that can open and shows a failure (failed status, red icon or bad chip
  // such as a non-zero exit) still opens: its body is the only place the error
  // shows. A failed row with `expandable={false}` has no such body and stays
  // static, so a clipped line does not open it either. A row its renderer
  // opens by default (`defaultOpen`) also opens: its body is the result itself
  // (a generated image, a published file to download).
  const staticRow = isStaticToolRow(useToolRowsHere(), {
    expandable,
    failed,
    iconTone,
    chipTone: chip?.tone,
    defaultOpen,
  });
  const opens = expandable && !staticRow;
  // An ancestor may seed the initial open state (screenshot instrumentation);
  // absent in normal app usage, where the row starts collapsed.
  const forcedDefaultOpen = useForcedDefaultOpen();
  const [openState, setOpen] = useState(defaultOpen ?? forcedDefaultOpen ?? false);
  // A static row is always closed, whatever seeded it open (screenshot
  // instrumentation or a search reveal), so its header keeps its preview,
  // thumbnail and chip and it never loads output.
  const open = openState && !staticRow;
  const searchReveal = useTimelineSearchReveal();
  useEffect(() => {
    if (searchReveal) setOpen(true);
  }, [searchReveal]);
  // A truncation notice is about raw output, which plain tool details never show.
  const plain = useToolDetails() === "plain";
  const truncationContext = useContext(ToolCallTruncationContext);
  const truncation = plain ? null : truncationContext;
  const compact = useContext(CompactActivityContext);
  // A previewed output reads its exact output when the row opens (once: a
  // failed read waits for Retry).
  const outputPreview = useContext(ToolOutputPreviewContext);
  const loadOutput = outputPreview?.load;
  const outputPending = outputPreview?.state === "preview";
  useEffect(() => {
    if (open && outputPending && !compact) loadOutput?.();
  }, [open, outputPending, loadOutput, compact]);
  const titleRef = useRef<HTMLSpanElement>(null);
  const previewRef = useRef<HTMLSpanElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const childBody = opens && (children != null || truncation != null);
  // A step with nothing behind it still opens when its one line is cut off,
  // so its whole title and note can be read (and copied). A static row never opens.
  const clipped = useClippedLine(
    titleRef,
    previewRef,
    !compact && !staticRow && !childBody && !media,
    open,
    `${typeof title === "string" ? title : ""}\u0000${typeof preview === "string" ? preview : ""}`,
  );
  if (compact) {
    const reelPreview = compactPreview === undefined ? preview : compactPreview;
    return (
      <span className="og-rolling-label">
        <span className={cn("shrink-0", ICON_TONE[iconTone])}>{icon}</span>
        <ShimmerText active="ancestor" tone="reel" className="og-command-reel">
          <span className={cn("og-reel-title", reelPreview ? "og-reel-title-with-preview" : null)}>
            {title}
          </span>
          {reelPreview ? (
            <span className="og-reel-preview text-og-fg-subtle">{reelPreview}</span>
          ) : null}
        </ShimmerText>
      </span>
    );
  }
  const hasBody = childBody || clipped;
  const expanded = open && hasBody;

  // The preview is detail-on-demand: it is suppressed once the row is open so a
  // path/stat shown in the body never also sits in the collapsed row.
  const previewVisible = preview != null && !open;
  const wraps = Boolean(outcomePreview) && previewVisible && !media;
  // On a row of two lines the chevron and icon stay with the first.
  const leadLine = wraps && "flex h-[1lh] items-center";

  // ONE full-row layout for EVERY tool — media or not — so the hit target always
  // equals the visible row. The chevron → icon → title lead; a flex spacer (or
  // the preview) fills the middle; the right gutter (ml-auto) carries the chip OR
  // the media thumbnail. There is no media-vs-non-media fork: the screenshot card
  // toggles from anywhere on the row, exactly like every other row.
  //
  // The row is the single Collapsible.Trigger (via `asChild` onto a div), so it
  // is the toggle surface. A div — not a native <button> — so the interactive
  // media thumbnail (itself a <button>) is valid nested DOM; that thumbnail calls
  // stopPropagation so activating it never toggles the row.
  //
  // Radix forwards aria-expanded / aria-controls / data-state and a click handler
  // onto the asChild child, but it does NOT synthesize the button role, tab stop,
  // or Enter/Space activation for a non-button element. We add those ourselves
  // (role/tabIndex/onKeyDown) so the row is a fully keyboard-operable button to
  // AT and the keyboard, matching its native-<button> siblings (TurnSummary).
  const rowClass = cn(
    "group/disclosure flex w-full min-w-0 items-center gap-2 rounded-og-sm px-1.5 py-1.5 text-left text-og-base",
    "text-og-fg-muted transition-colors duration-150",
    // A tool row is a touch target on coarse pointers: grow its hit area to the
    // 44px mobile minimum without loosening the dense desktop rail.
    "pointer-coarse:min-h-11 pointer-coarse:py-2.5",
    wraps && "items-start pointer-coarse:py-[calc((2.75rem-1lh)/2)]",
  );
  // The chevron rotates to point down when open; it tracks `data-state` on this
  // same row (the Trigger), so the affordance never freezes.
  const inner = (
    <>
      {hasBody ? (
        <ChevronRightIcon
          className={cn(
            "size-3.5 shrink-0 text-og-fg-subtle transition-transform duration-[var(--_og-duration-disclose)] ease-og-in-out group-data-[state=open]/disclosure:rotate-90",
            wraps && "my-[calc((1lh-0.875rem)/2)]",
          )}
        />
      ) : (
        <span className="size-3.5 shrink-0" />
      )}
      <span className={cn("shrink-0", leadLine, ICON_TONE[iconTone])}>{icon}</span>
      <ShimmerText
        active={Boolean(running)}
        tone="reel"
        className={cn(
          "og-command-reel",
          running && "og-command-reel-running",
          wraps && "flex-wrap gap-y-0!",
        )}
      >
        <span
          ref={titleRef}
          className={cn(
            "min-w-0 shrink text-og-base font-medium",
            // Open, the whole title shows; closed, it keeps to one line.
            expanded ? "whitespace-normal [overflow-wrap:anywhere]" : "truncate",
            titleMono && "font-og-mono text-og-sm font-normal",
          )}
        >
          {title}
        </span>
        {previewVisible && !media ? (
          <span
            ref={previewRef}
            className={cn(
              "min-w-0 text-og-sm text-og-fg-subtle",
              wraps
                ? "[overflow-wrap:anywhere]"
                : // A plain static row can't open to reveal its status. Give it its
                  // natural width up to 3/5 of the line, then any room the title leaves.
                  cn("truncate", staticRow && plain ? "w-3/5 max-w-max grow shrink-0" : "flex-1"),
            )}
          >
            {preview}
          </span>
        ) : (
          <span className="flex-1" />
        )}
      </ShimmerText>
      {/* The right gutter carries at most ONE signal: the media thumbnail, else a
          terse settle chip (hidden once expanded — the body owns the detail);
          an open step keeps it for Copy, which sits beside the row (a button
          inside the row's own button role would be hidden from AT). */}
      {expanded ? (
        <span aria-hidden="true" className="ml-auto size-6 shrink-0 pointer-coarse:size-11" />
      ) : media && !open ? (
        <span className="ml-auto flex shrink-0 items-center gap-2 pl-2">{media}</span>
      ) : chip && !open ? (
        <span className="ml-auto shrink-0 pl-2">
          <Chip chip={chip} />
        </span>
      ) : null}
    </>
  );

  // A `data-status` attribute on the root lets tests (and AT) detect the item's
  // settled state regardless of whether the chip slot is occupied by media.
  const dataStatus = cancelled ? "cancelled" : failed ? "failed" : undefined;

  // Native disclosure (not radix-ui Collapsible): importing `radix-ui` from the
  // timeline registry pulls Popper into the session share-graph and crashes
  // lazy workspace settings (`createPopperScope is not a function`).
  //
  // One DOM shape whether or not the row opens, so a row that becomes
  // expandable (its line got cut off) keeps the same title and note nodes,
  // which the clipping measurement goes on observing.
  return (
    <div className="relative">
      <div
        {...(hasBody
          ? {
              role: "button",
              tabIndex: 0,
              "aria-expanded": open,
              "data-state": open ? "open" : "closed",
              onClick: (event: MouseEvent<HTMLDivElement>) => {
                // Selecting the row's text to copy it leaves the row as it is.
                if (hasTextSelectionIn(event.currentTarget)) return;
                setOpen((prev) => !prev);
              },
              onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  setOpen((prev) => !prev);
                }
              },
            }
          : {})}
        data-status={dataStatus}
        className={cn(
          rowClass,
          hasBody
            ? [
                "cursor-pointer outline-hidden hover:bg-og-surface-1 hover:text-og-fg",
                "focus-visible:ring-2 focus-visible:ring-og-accent focus-visible:ring-offset-0",
              ]
            : "cursor-default",
        )}
      >
        {inner}
      </div>
      {expanded ? (
        <span className="absolute right-1.5 top-1.5 pointer-coarse:top-2.5">
          <StepCopyButton titleRef={titleRef} bodyRef={bodyRef} />
        </span>
      ) : null}
      {expanded ? (
        <div
          ref={bodyRef}
          className="mb-2 ml-7 mt-1.5 flex flex-col gap-2 overflow-hidden animate-og-expand empty:hidden"
        >
          {!childBody ? (
            // A step without details: its note, in full.
            preview != null && !media ? (
              <div className="whitespace-pre-wrap text-og-sm leading-5 text-og-fg-subtle [overflow-wrap:anywhere]">
                {preview}
              </div>
            ) : null
          ) : outputPreview && loadOutput && outputPreview.state !== "error" ? (
            // Never show a preview's body as if it were the whole output.
            <div
              data-og-tool-output-loading=""
              role="status"
              className="text-og-sm leading-5 text-og-fg-subtle"
            >
              {t("timeline.shared.loadingFullOutput")}
            </div>
          ) : outputPreview ? (
            <>
              <ToolOutputPreviewNotice preview={outputPreview} />
              <ToolOutputPreviewContext.Provider value={null}>
                {children}
              </ToolOutputPreviewContext.Provider>
            </>
          ) : (
            children
          )}
          {truncation ? <ToolCallTruncationNotice truncation={truncation} /> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Whether a closed row's one line (its title or note) is cut off. Measured
 * only while `enabled` and kept while the row is open (when the line wraps),
 * so opening a clipped row never takes its body away.
 */
function useClippedLine(
  titleRef: RefObject<HTMLElement | null>,
  previewRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  open: boolean,
  contentKey: string,
): boolean {
  const [clipped, setClipped] = useState(false);
  const holding = open && clipped;
  useIsomorphicLayoutEffect(() => {
    if (!enabled || holding) return;
    const measure = () => {
      const cut = [titleRef.current, previewRef.current].some(
        (element) => element != null && element.scrollWidth > element.clientWidth + 1,
      );
      setClipped((current) => (current === cut ? current : cut));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const element of [titleRef.current, previewRef.current]) {
      if (element) observer.observe(element);
    }
    return () => observer.disconnect();
  }, [enabled, holding, open, contentKey, titleRef, previewRef]);
  return enabled && clipped;
}

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/** A drag-selection inside the row, which a click must not turn into a toggle. */
function hasTextSelectionIn(element: HTMLElement): boolean {
  const selection = typeof window === "undefined" ? null : window.getSelection();
  if (!selection || selection.isCollapsed || selection.toString().trim() === "") return false;
  return element.contains(selection.anchorNode) || element.contains(selection.focusNode);
}

function readableText(element: HTMLElement | null): string {
  if (!element) return "";
  // innerText keeps line breaks between blocks where the DOM supports it.
  const text = typeof element.innerText === "string" ? element.innerText : element.textContent;
  return (text ?? "").trim();
}

/** The step's whole text as shown: its title, then what opened below it. */
export function activityStepText(title: HTMLElement | null, body: HTMLElement | null): string {
  return [readableText(title), readableText(body)].filter(Boolean).join("\n\n");
}

const STEP_COPIED_MS = 1600;

/**
 * Copy for an open step, in the gutter its chip leaves. A plain icon button
 * (no tooltip layer: the timeline registry stays free of Popper).
 */
function StepCopyButton({
  titleRef,
  bodyRef,
}: {
  titleRef: RefObject<HTMLElement | null>;
  bodyRef: RefObject<HTMLElement | null>;
}) {
  const t = useOpenGeniText();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const label = copied ? t("copyButton.copied") : t("timeline.shared.copyStep");
  return (
    <button
      type="button"
      data-og-copy-step=""
      data-state={copied ? "copied" : "idle"}
      aria-label={label}
      title={label}
      onClick={(event) => {
        event.stopPropagation();
        void copyTextToClipboard(activityStepText(titleRef.current, bodyRef.current)).then((ok) => {
          if (!ok) return;
          setCopied(true);
          if (timer.current !== null) clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            timer.current = null;
            setCopied(false);
          }, STEP_COPIED_MS);
        });
      }}
      className={cn(
        "inline-flex size-6 items-center justify-center rounded-og-sm text-og-fg-subtle pointer-coarse:size-11",
        "transition-colors duration-150 hover:bg-og-surface-2/80 hover:text-og-fg",
        "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40",
        copied && "text-og-accent",
      )}
    >
      {copied ? (
        <CheckIcon className="size-3.5" aria-hidden />
      ) : (
        <CopyIcon className="size-3.5" aria-hidden />
      )}
    </button>
  );
}

/** Says the body below is a preview, with Retry when the exact read failed. */
function ToolOutputPreviewNotice({ preview }: { preview: ToolOutputPreview }) {
  const t = useOpenGeniText();
  const retry = preview.load;
  return (
    <div
      data-og-tool-output-preview=""
      role="status"
      className="flex flex-wrap items-center gap-x-2 text-og-sm leading-5 text-og-fg-subtle"
    >
      <span>
        {retry ? t("timeline.shared.outputPreviewFailed") : t("timeline.shared.outputPreviewOnly")}
      </span>
      {retry ? (
        <button
          type="button"
          onClick={retry}
          className="rounded-og-sm font-medium text-og-fg-muted underline-offset-2 hover:text-og-fg hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent"
        >
          {t("timeline.shared.retryFullOutput")}
        </button>
      ) : null}
    </div>
  );
}

function ToolCallTruncationNotice({ truncation }: { truncation: ToolCallTruncation }) {
  const t = useOpenGeniText();
  const fullEvidence = truncation.fullEvidence.available
    ? "retained"
    : (truncation.fullEvidence.reason ?? "unavailable");
  return (
    <div data-og-tool-output-truncation="" className="text-og-sm leading-5 text-og-fg-subtle">
      {t("timeline.shared.outputBoundedAt")}{" "}
      <code className="font-og-mono">{truncation.surface}</code>
      {truncation.omittedBytes != null && truncation.omittedBytes > 0
        ? ` · ${t("timeline.shared.bytesOmitted", { count: truncation.omittedBytes, bytes: truncation.omittedBytes.toLocaleString(t.locale) })}`
        : null}
      {` · ${t("timeline.shared.truncationReason")} `}
      <code className="font-og-mono">{truncation.reason}</code>
      {` · ${t("timeline.shared.fullEvidence")} `}
      <code className="font-og-mono">{fullEvidence}</code>
    </div>
  );
}

/**
 * The right-gutter settle chip. Color is spent only on the exception: a failure
 * is a red dot + red text (the one colored token in a healthy run); success and
 * metadata are bare muted text with no dot. No box, no fill (see the CHIP
 * DOCTRINE above). A `bad` chip with empty text is a lone dot (no trailing void).
 */
function Chip({ chip }: { chip: DisclosureChip }) {
  const base = "inline-flex items-center font-og-mono text-og-xs leading-none";
  const withText = chip.text ? "gap-1.5" : "gap-0";
  if (chip.tone === "bad") {
    return (
      <span className={cn(base, withText, "text-og-status-failed")}>
        <span className="size-1.5 rounded-full bg-og-status-failed" />
        {chip.text}
      </span>
    );
  }
  // "interrupted" is a calm cancelled signal: same quiet weight as muted, no
  // dot, no red — just a slightly more prominent subtle text so "interrupted"
  // reads at a glance without demanding attention the way a failure does.
  if (chip.tone === "interrupted") {
    return <span className={cn(base, "text-og-fg-subtle og-cancelled-chip")}>{chip.text}</span>;
  }
  // ok and muted are the same quiet weight — success never earns a hue.
  return <span className={cn(base, "text-og-fg-subtle")}>{chip.text}</span>;
}

/* --- terminal output block (exec / write_stdin) ---------------------------- */

type TermBlockProps = Parameters<typeof TermBlockView>[0];

/** Terminal output under a tool row; plain tool details never show it. */
export function TermBlock(props: TermBlockProps) {
  return useToolDetails() === "plain" ? null : <TermBlockView {...props} />;
}

function TermBlockView({
  command,
  workdir,
  output,
  live,
  tailLines = 12,
  failed,
}: {
  /**
   * The command shown in full above the output (a command row's title says
   * what it did in plain words, so this is where the command itself reads).
   * Pass `null` when the row title already carries it: the header then drops
   * the command, and the whole prompt line if there is no workdir either.
   */
  command: string | null;
  workdir?: string | null | undefined;
  /** The FULL output. TermBlock owns the tail/full slicing internally. */
  output: string;
  live?: boolean | undefined;
  /** A non-zero exit / failed call — tints the left accent red (the one hue). */
  failed?: boolean | undefined;
  /**
   * When the output exceeds the tail window, only the last `tailLines` are shown
   * with a "show full output" toggle. The component holds the full text, so the
   * toggle reveals the rest (never a dead affordance). Defaults to 12.
   */
  tailLines?: number | undefined;
}) {
  const t = useOpenGeniText();
  const [full, setFull] = useState(false);
  const empty = output.trim() === "";
  const lines = output.split("\n");
  const big = lines.length > tailLines + 4;
  const shown = full || !big ? output : lines.slice(-tailLines).join("\n");
  const showMore = big && !full;
  const showHeader = command != null || workdir != null;

  // No frame, no fill: a quiet monospace run flush on the page, marked only by a
  // 2px left accent so it reads as terminal output at a glance without becoming
  // yet another nested box. Color is spent only on the exception — a settled run
  // gets a calm neutral rule, a live one the running hue, a failed one the red.
  return (
    <div
      className={cn(
        "min-w-0 border-l-2 pl-3",
        failed
          ? "border-og-status-failed/50"
          : live
            ? "border-og-status-running/50"
            : "border-og-border",
      )}
    >
      {showHeader ? (
        <div className="flex items-start gap-2 pb-1">
          <span className="select-none text-og-status-idle">$</span>
          {command != null ? (
            <span className="max-h-64 min-w-0 flex-1 overflow-auto whitespace-pre-wrap wrap-anywhere font-og-mono text-og-sm text-og-fg-muted">
              <SecretRefText text={command} />
            </span>
          ) : (
            <span className="flex-1" />
          )}
          {workdir ? (
            <span className="shrink-0 font-og-mono text-og-xs text-og-fg-subtle">{workdir}</span>
          ) : null}
        </div>
      ) : null}
      {empty ? (
        <p className="font-og-mono text-og-xs italic text-og-fg-subtle">
          {t("timeline.shared.noOutput")}
        </p>
      ) : (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap wrap-anywhere font-og-mono text-og-xs leading-5 text-og-fg-muted">
          {shown}
          {live ? (
            <span className="ml-px inline-block h-[1em] w-[2px] translate-y-[2px] animate-og-blink bg-og-accent align-middle" />
          ) : null}
        </pre>
      )}
      {showMore ? (
        <button
          type="button"
          onClick={() => setFull(true)}
          className="mt-1 text-left text-og-xs text-og-fg-subtle transition-colors hover:text-og-fg"
        >
          {t("timeline.shared.showFullOutputLengthLines", { length: lines.length })}
        </button>
      ) : null}
    </div>
  );
}

/* --- generic payload block -------------------------------------------------- */

export function PayloadBlock({
  label,
  value,
  failed,
}: {
  label: string;
  value: unknown;
  failed?: boolean | undefined;
}) {
  const plain = useToolDetails() === "plain";
  // Signed links never show their signature.
  const shown = redactPayload(value);
  const text = typeof shown === "string" ? shown : stringifyPayload(shown);
  // Raw arguments and output are developer detail: plain tool details never show them.
  if (plain || !text || text.trim() === "") {
    return null;
  }
  // Flush on the page, no frame — a labelled monospace run marked only by a 2px
  // left accent (red when the call failed, otherwise a calm neutral rule), so a
  // payload reads as detail hanging off the row, never a nested card.
  return (
    <div
      className={cn(
        "min-w-0 border-l-2 pl-3",
        failed ? "border-og-status-failed/50" : "border-og-border",
      )}
    >
      <p className="mb-1 text-og-xs font-medium uppercase tracking-[0.08em] text-og-fg-subtle">
        {label}
      </p>
      <pre
        className={cn(
          "max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere font-og-mono text-og-xs leading-5",
          failed ? "text-og-status-failed" : "text-og-fg-muted",
        )}
      >
        <SecretRefText text={text} />
      </pre>
    </div>
  );
}

/** A quiet inline note inside an expanded body (lost output, empty frame, …). */
export function BodyNote({
  children,
  tone,
}: {
  children: ReactNode;
  tone?: "error" | "muted" | undefined;
}) {
  if (tone === "error") {
    // A quiet error run marked by a 2px red accent — the same flush, frameless
    // language as the payload/output blocks, not a filled callout box.
    return (
      <div className="border-l-2 border-og-status-failed/50 pl-3 font-og-mono text-og-xs leading-5 text-og-status-failed">
        {children}
      </div>
    );
  }
  return <p className="px-0.5 text-og-sm italic leading-5 text-og-fg-subtle">{children}</p>;
}

/* --- screenshot thumbnail + media states ------------------------------------ */

/**
 * The shared inline-media footprint, so thumb / skeleton / empty align. Sized to
 * the row's line height (~28px) so a media row never out-weighs a text row and
 * the single-column rhythm holds.
 */
const MEDIA_BOX = "h-7 w-[52px] shrink-0 rounded-og-xs border border-og-border";

/**
 * A loading screenshot placeholder. A faint camera glyph over a shimmering box,
 * so a still frame of the running state reads unambiguously as "capturing" — not
 * a broken thumbnail.
 */
export function MediaSkeleton() {
  return (
    <span
      className={cn(
        MEDIA_BOX,
        "relative inline-flex items-center justify-center overflow-hidden bg-og-surface-2",
      )}
    >
      <span className="absolute inset-0 animate-og-pulse bg-og-surface-3/50" />
      <CameraIcon className="relative size-3.5 text-og-fg-subtle" />
    </span>
  );
}

/** A standardized "tool ran, produced no image" placeholder in the media slot. */
export function MediaEmpty() {
  return (
    <span className={cn(MEDIA_BOX, "inline-flex items-center justify-center bg-og-bg")}>
      <CameraOffIcon className="size-3.5 text-og-fg-subtle" />
    </span>
  );
}

/**
 * A small inline screenshot thumbnail that opens the app lightbox on click.
 *
 * Requires a `LightboxProvider` ancestor for the click-to-expand affordance.
 * Outside one it degrades to a plain, non-interactive image — never a dead
 * "Expand" button that announces an action it cannot perform.
 */
export function Thumbnail({
  src,
  caption,
  alt = "screenshot",
  expandLabel: expandLabelProp,
  lightboxLabel: lightboxLabelProp,
  downloadFilename,
}: {
  src: string;
  caption?: string | undefined;
  alt?: string;
  expandLabel?: string | undefined;
  lightboxLabel?: string | undefined;
  downloadFilename?: string | undefined;
}) {
  const t = useOpenGeniText();
  const expandLabel =
    expandLabelProp === undefined ? t("timeline.shared.expandScreenshot") : expandLabelProp;
  const lightboxLabel =
    lightboxLabelProp === undefined ? t("timeline.shared.screenshot") : lightboxLabelProp;
  const lightbox = useLightboxOptional();
  const { failed, onError } = useImageLoadRecovery(displayImageSrc(src));
  if (failed) {
    return <MediaEmpty />;
  }
  // A plain <img> (not a framework Image): this is a framework-agnostic SDK, so
  // the host's image component is unavailable and unwanted here.
  const img = (
    <img
      src={displayImageSrc(src)}
      alt={alt}
      onError={onError}
      className="h-full w-full object-cover transition-opacity group-hover/thumb:opacity-80"
    />
  );
  if (!lightbox) {
    return <span className={cn(MEDIA_BOX, "inline-flex overflow-hidden bg-og-bg")}>{img}</span>;
  }
  // The thumbnail is a real, independently-focusable button nested inside the
  // row's disclosure trigger. It stops both pointer AND keyboard activation from
  // bubbling, so opening the lightbox never also toggles the row.
  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        lightbox.open(src, caption, event.currentTarget, lightboxLabel, downloadFilename);
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.stopPropagation();
        }
      }}
      className={cn(
        MEDIA_BOX,
        "group/thumb relative inline-flex overflow-hidden bg-og-bg outline-hidden",
        "focus-visible:ring-2 focus-visible:ring-og-accent",
      )}
      aria-label={expandLabel}
    >
      {img}
    </button>
  );
}

/**
 * The expanded screenshot inside a tool body: a contained, clickable preview
 * (opens the lightbox) with a quiet caption. Constrained height + object-contain
 * so it never breaks the row layout. Like {@link Thumbnail}, it degrades to a
 * plain image outside a `LightboxProvider`.
 */
export function ScreenshotFigure({
  src,
  caption,
  showCaption = true,
  alt = "screenshot",
  expandLabel: expandLabelProp,
  lightboxLabel: lightboxLabelProp,
  downloadFilename,
}: {
  src: string;
  caption?: string | undefined;
  /** Off when the row above already says the same; the lightbox keeps it. */
  showCaption?: boolean | undefined;
  alt?: string;
  expandLabel?: string | undefined;
  lightboxLabel?: string | undefined;
  downloadFilename?: string | undefined;
}) {
  const t = useOpenGeniText();
  const expandLabel =
    expandLabelProp === undefined ? t("timeline.shared.expandScreenshot") : expandLabelProp;
  const lightboxLabel =
    lightboxLabelProp === undefined ? t("timeline.shared.screenshot") : lightboxLabelProp;
  const lightbox = useLightboxOptional();
  const { failed, onError } = useImageLoadRecovery(displayImageSrc(src));
  const surface = "block w-full overflow-hidden rounded-og-md border border-og-border bg-og-bg";
  // A plain <img>, like {@link Thumbnail} — a framework-agnostic SDK has no host
  // Image component to defer to.
  const img = (
    <img
      src={displayImageSrc(src)}
      alt={alt}
      onError={onError}
      className="max-h-80 w-full object-contain"
    />
  );
  return (
    <figure className="m-0 min-w-0">
      {failed ? (
        <div className="rounded-og-md border border-og-border bg-og-bg px-3 py-6 text-center font-og-mono text-og-xs text-og-fg-subtle">
          {t("timeline.shared.imageUnavailable")}
        </div>
      ) : lightbox ? (
        <button
          type="button"
          onClick={(event) =>
            lightbox.open(src, caption, event.currentTarget, lightboxLabel, downloadFilename)
          }
          className={surface}
          aria-label={expandLabel}
        >
          {img}
        </button>
      ) : (
        <div className={surface}>{img}</div>
      )}
      {caption && showCaption ? (
        <figcaption className="mt-1.5 font-og-mono text-og-xs text-og-fg-subtle">
          {caption}
        </figcaption>
      ) : null}
    </figure>
  );
}
