import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ElementType,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { ArrowLeftIcon, LoaderCircleIcon, LockIcon, XIcon } from "lucide-react";
import { Dialog as DialogPrimitive } from "radix-ui";
import { ModalLayer } from "../lib/modal-layer";

import { useOpenGeniText } from "../messages/runtime";
import { Button } from "./button";
import { TechnicalDetails } from "./error-message";
import { Notice } from "./notice";
import { SectionFrameReset } from "./section-variant";
import { Skeleton } from "./skeleton";
import type { AnalyticsAction } from "./analytics-actions";
import { apiErrorTechnicalFacts, userErrorTextWithoutReference } from "./api-error";
import { cn } from "../lib/cn";
import { containedPortal } from "./portal-container";
import { useWindowBarTitle, WindowBarTitleBoundary } from "./window-bar-title";

const DialogContainedPortal = containedPortal(DialogPrimitive.Portal);

/* ----------------------------------------------------------------------------
   FormFrame, FormDialog, FormPage and FormInline (brief 7.15).

   One anatomy for every create and edit form: a title, one vertical column of
   fields, server errors inside the form, and a footer with Cancel (ghost) and
   one primary. Enter submits; Cmd/Ctrl+Enter submits from a textarea.

   The frame renders in four presentations:
   - "dialog": centred 480/560/640px panel; a bottom sheet on phones.
   - "sheet":  full-height right sheet for longer forms (see form-sheet.tsx).
   - "page":   a full page with a back link, for long creates.
   - "inline": a panel in the page flow.

   `onSubmit` may be async. Returning `false` keeps the form open (for
   example after client validation); throwing shows the error's message
   inside the form. Anything else counts as success and calls `onSubmitted`.
   -------------------------------------------------------------------------- */

export type FormVariant = "dialog" | "sheet" | "page" | "inline";

/** A form page's frame: the DetailPage column (960px, 32px sides, 16px on phones). */
const PAGE_FRAME = "mx-auto w-full max-w-[960px] px-8 max-sm:px-4 @max-[26rem]/form:px-4";
export type FormDialogSize = "sm" | "md" | "lg";

type SubmitResult = void | boolean;

interface FormChrome {
  Title: ElementType;
  Description: ElementType;
  /** Radix Close, rendered asChild around the close button. */
  Close: ElementType | null;
}

const FormChromeContext = createContext<FormChrome | null>(null);

const DIALOG_CHROME: FormChrome = {
  Title: DialogPrimitive.Title,
  Description: DialogPrimitive.Description,
  Close: DialogPrimitive.Close,
};

/** Provides Radix title, description and close parts to a frame inside a Radix dialog. */
export function FormDialogChromeProvider({ children }: { children: ReactNode }) {
  return <FormChromeContext.Provider value={DIALOG_CHROME}>{children}</FormChromeContext.Provider>;
}

export interface FormFrameProps {
  /** Presentation. Default "dialog". */
  variant?: FormVariant | undefined;
  /** Names the object and the outcome: "New variable set", "Replace value". */
  title: ReactNode;
  /** One sentence under the title. */
  description?: ReactNode | undefined;
  /** A 40px tile or icon before the title (dialog and sheet only). */
  leading?: ReactNode | undefined;
  /** Right of the title, for example a status badge. */
  headerAside?: ReactNode | undefined;
  /** The fields. Wrap them in `FieldStack` for the 24px rhythm. */
  children?: ReactNode | undefined;
  /** Verb + object: "Create variable set". */
  submitLabel: ReactNode;
  /** Shown with a spinner while submitting: "Creating…". */
  pendingLabel?: ReactNode | undefined;
  /** Closed product-analytics label for the primary button (never derived from text). */
  submitAnalyticsAction?: AnalyticsAction | null | undefined;
  /** Pass null to hide Cancel (for example on a one-time secret step). */
  cancelLabel?: ReactNode | null | undefined;
  /** "destructive" fills the primary in danger, for confirmations. */
  tone?: "default" | "destructive" | undefined;
  onSubmit?:
    | ((event: FormEvent<HTMLFormElement>) => SubmitResult | Promise<SubmitResult>)
    | undefined;
  /** Called after a successful submit. */
  onSubmitted?: (() => void) | undefined;
  onCancel?: (() => void) | undefined;
  /** Controlled submitting state. Defaults to tracking `onSubmit`'s promise. */
  pending?: boolean | undefined;
  onPendingChange?: ((pending: boolean) => void) | undefined;
  /** A server error, rendered inside the form above the footer. */
  error?: ReactNode | undefined;
  submitDisabled?: boolean | undefined;
  /** Why the primary is disabled, shown in the footer: who can fix it. */
  disabledReason?: ReactNode | undefined;
  /** Quiet content at the start of the footer, for example "Runs with your connected accounts." */
  footerStart?: ReactNode | undefined;
  /** Replaces the Cancel and primary buttons entirely; false hides the footer (a step that waits). */
  footer?: ReactNode | false | undefined;
  /** Close button in the header (dialog and sheet). Default true. */
  showClose?: boolean | undefined;
  /** Back link above the title (page only). */
  back?:
    | {
        label: ReactNode;
        href?: string | undefined;
        onClick?: (() => void) | undefined;
      }
    | undefined;
  /** What gets focus when an overlay opens: the first field (default) or Cancel. */
  initialFocus?: "field" | "cancel" | undefined;
  /** The current values are loading (an edit form): fields show as placeholders. */
  loading?: boolean | undefined;
  /** How many field placeholders to show while loading. Default 3. */
  loadingFields?: number | undefined;
  className?: string | undefined;
  bodyClassName?: string | undefined;
  /**
   * Inline only: the form sits on the page without its own box, aligned
   * with the page's other sections (a settings tab with one row style).
   */
  plain?: boolean | undefined;
}

/** What went wrong and what to do; an API error's status and reference go behind Technical details. */
function errorMessage(error: unknown): ReactNode {
  const facts = apiErrorTechnicalFacts(error);
  if (facts.length === 0) return userErrorTextWithoutReference(error);
  return (
    <>
      {userErrorTextWithoutReference(error)}
      <div className="mt-1">
        <TechnicalDetails facts={facts} />
      </div>
    </>
  );
}

const SUBMITTABLE =
  "input:not([type=hidden]):not(:disabled):not([readonly]), textarea:not(:disabled):not([readonly])";

/** First focusable field in a form body, for initial focus and after a failed submit. */
export function firstFormField(root: ParentNode | null, invalidOnly = false): HTMLElement | null {
  if (!root) return null;
  const explicit = root.querySelector<HTMLElement>("[data-autofocus]");
  if (!invalidOnly && explicit) return explicit;
  const selector = invalidOnly
    ? '[aria-invalid="true"]'
    : `${SUBMITTABLE}, select:not(:disabled), [role="radiogroup"] [tabindex="0"]`;
  return root.querySelector<HTMLElement>(selector);
}

export function FormFrame({
  variant = "dialog",
  title,
  description,
  leading,
  headerAside,
  children,
  submitLabel,
  pendingLabel,
  submitAnalyticsAction,
  cancelLabel,
  tone = "default",
  onSubmit,
  onSubmitted,
  onCancel,
  pending: pendingProp,
  onPendingChange,
  error,
  submitDisabled = false,
  disabledReason,
  footerStart,
  footer,
  showClose = true,
  back,
  initialFocus = "field",
  loading = false,
  loadingFields = 3,
  className,
  bodyClassName,
  plain = false,
}: FormFrameProps) {
  const framed = variant === "inline" && !plain;
  const msg = useOpenGeniText();
  const cancelText = cancelLabel === undefined ? msg("formDialog.cancel") : cancelLabel;
  const chrome = useContext(FormChromeContext);
  const [internalPending, setInternalPending] = useState(false);
  const [thrown, setThrown] = useState<ReactNode>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const footerRef = useRef<HTMLElement>(null);
  usePageFooterAtScrollportEdge(footerRef, variant === "page" && footer !== false);
  // A submit that finishes after the person left the form (a page they
  // navigated away from) must not act on it: closing it would navigate back.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const reasonId = useId();
  const pending = pendingProp ?? internalPending;
  const shownError = error ?? thrown;

  const setPending = useCallback(
    (next: boolean) => {
      setInternalPending(next);
      onPendingChange?.(next);
    },
    [onPendingChange],
  );

  /** To the field to fix; else to what went wrong, which a long dialog has below what shows. */
  const showWhatFailed = () => {
    requestAnimationFrame(() => {
      const invalid = firstFormField(bodyRef.current, true);
      if (invalid) invalid.focus();
      else if (overlay) errorRef.current?.scrollIntoView?.({ block: "nearest" });
    });
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // A dialog portalled out of another form (a confirmation opened from a
    // field) is still its child in React, so its submit would otherwise also
    // submit that outer form, with the field's value from before the confirm.
    event.stopPropagation();
    if (pending || submitDisabled) return;
    setThrown(null);
    if (!onSubmit) {
      onSubmitted?.();
      return;
    }
    let succeeded = false;
    setPending(true);
    try {
      const result = await onSubmit(event);
      succeeded = result !== false;
    } catch (caught) {
      if (mountedRef.current) setThrown(errorMessage(caught));
    } finally {
      // The owner's bookkeeping outlives the form: a dialog closed by its
      // owner during the save refuses Escape until it hears the save ended.
      if (mountedRef.current) setPending(false);
      else onPendingChange?.(false);
    }
    if (!mountedRef.current) return;
    if (succeeded) onSubmitted?.();
    else showWhatFailed();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey) &&
      event.target instanceof HTMLTextAreaElement
    ) {
      event.preventDefault();
      event.currentTarget.requestSubmit();
    }
  };

  const Title = chrome?.Title ?? (variant === "page" ? "h1" : "h2");
  // A form page's title goes in the macOS window bar, as a page header's does.
  const titleInWindowBar = useWindowBarTitle(variant === "page" ? title : null);
  const Description = chrome?.Description ?? "p";
  const Close = chrome?.Close ?? null;
  const overlay = variant === "dialog" || variant === "sheet";

  const closeButton =
    overlay && showClose ? (
      Close ? (
        <Close asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={msg("formDialog.close")}
            disabled={pending}
            className="shrink-0 text-og-fg-muted hover:text-og-fg pointer-coarse:size-11"
          >
            <XIcon />
          </Button>
        </Close>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={msg("formDialog.close")}
          disabled={pending}
          onClick={onCancel}
          className="shrink-0 text-og-fg-muted hover:text-og-fg pointer-coarse:size-11"
        >
          <XIcon />
        </Button>
      )
    ) : null;

  const reason = submitDisabled && disabledReason && !pending ? disabledReason : null;

  const actions =
    footer || footer === false ? (
      footer
    ) : (
      <div
        className={cn(
          "flex shrink-0 items-center gap-2",
          variant !== "inline" &&
            "@max-[26rem]/form:w-full @max-[26rem]/form:flex-col-reverse @max-[26rem]/form:items-stretch",
        )}
      >
        {cancelText !== null ? (
          <Button
            type="button"
            variant="ghost"
            disabled={pending}
            onClick={onCancel}
            data-autofocus={initialFocus === "cancel" ? true : undefined}
            className="pointer-coarse:h-11"
          >
            {cancelText}
          </Button>
        ) : null}
        <Button
          type="submit"
          data-analytics-action={submitAnalyticsAction ?? undefined}
          variant={tone === "destructive" ? "destructive" : "default"}
          // Busy is not disabled: the primary keeps its colour and its focus while
          // the spinner runs (a disabled button drops focus to the page), and a
          // second press is ignored by the submit handler.
          disabled={submitDisabled || loading}
          aria-disabled={pending || undefined}
          aria-describedby={reason ? reasonId : undefined}
          className={cn("pointer-coarse:h-11", pending && "cursor-progress")}
        >
          {pending ? (
            <>
              <LoaderCircleIcon aria-hidden="true" className="motion-safe:animate-og-tw-spin" />
              {pendingLabel ?? submitLabel}
            </>
          ) : (
            submitLabel
          )}
        </Button>
      </div>
    );

  const start = reason ? (
    <p
      id={reasonId}
      className="flex min-w-0 items-start gap-1.5 text-xs leading-4.5 text-og-fg-muted"
    >
      <LockIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-og-fg-subtle" />
      <span className="min-w-0">{reason}</span>
    </p>
  ) : footerStart ? (
    <div className="min-w-0 text-xs leading-4.5 text-og-fg-muted">{footerStart}</div>
  ) : null;

  const errorBlock = shownError ? (
    <div ref={errorRef} role="alert" className="min-w-0 scroll-my-5">
      <Notice tone="failed">{shownError}</Notice>
    </div>
  ) : null;

  return (
    <div
      data-slot="form-frame"
      data-variant={variant}
      className={cn(
        "@container/form flex min-h-0 min-w-0 flex-col text-og-fg",
        variant === "dialog" &&
          "rounded-og-tw-2xl border border-og-border bg-og-surface-1 shadow-[var(--og-shadow-lg)]",
        variant === "sheet" && "h-full bg-og-surface-1",
        variant === "page" && "bg-og-bg",
        framed && "rounded-og-lg border border-og-border bg-og-surface-1",
        className,
      )}
    >
      <form
        noValidate
        aria-busy={pending || undefined}
        onSubmit={(event) => void handleSubmit(event)}
        onKeyDown={handleKeyDown}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {variant === "page" ? (
          // The 640px column starts where a DetailPage's content starts (the
          // same 960px frame and padding), so moving between an object's page
          // and its edit page doesn't shift the back link or the title.
          <header className={cn(PAGE_FRAME, "pt-6 [&>*]:max-w-[640px]")}>
            {back ? (
              back.href ? (
                <a
                  href={back.href}
                  onClick={back.onClick}
                  className="mb-4 inline-flex items-center gap-1.5 rounded-og-md text-sm font-medium text-og-fg-muted transition-colors duration-[120ms] hover:text-og-fg pointer-coarse:min-h-11"
                >
                  <ArrowLeftIcon aria-hidden="true" className="size-4" />
                  {back.label}
                </a>
              ) : (
                <button
                  type="button"
                  onClick={back.onClick}
                  className="mb-4 inline-flex items-center gap-1.5 rounded-og-md text-sm font-medium text-og-fg-muted transition-colors duration-[120ms] hover:text-og-fg pointer-coarse:min-h-11"
                >
                  <ArrowLeftIcon aria-hidden="true" className="size-4" />
                  {back.label}
                </button>
              )
            ) : null}
            <div className="flex min-w-0 items-start justify-between gap-4 border-b border-og-border pb-4">
              <div className="min-w-0">
                {/* Focusable from script only: a form page opened in place moves focus here. */}
                <Title
                  tabIndex={-1}
                  className={cn(
                    "text-xl font-semibold tracking-[-0.012em] text-og-fg outline-hidden",
                    titleInWindowBar && "sr-only",
                  )}
                >
                  {title}
                </Title>
                {description ? (
                  <Description className="mt-1 text-sm text-og-fg-muted">{description}</Description>
                ) : null}
              </div>
              {headerAside ? <div className="shrink-0">{headerAside}</div> : null}
            </div>
          </header>
        ) : (
          <header
            className={cn(
              "flex min-w-0 shrink-0 items-start gap-3",
              variant === "dialog" && "px-6 pt-5 pb-4 @max-[26rem]/form:px-5",
              variant === "sheet" && "border-b border-og-border px-6 py-5 @max-[26rem]/form:px-5",
              variant === "inline" && (plain ? "pb-4" : "px-5 pt-4 pb-5"),
            )}
          >
            {leading && variant !== "inline" ? <div className="shrink-0">{leading}</div> : null}
            <div className={cn("min-w-0 flex-1", variant !== "inline" && "pt-1")}>
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <Title
                  className={cn(
                    "min-w-0 font-semibold break-words text-og-fg",
                    variant === "inline" ? "text-sm" : "text-lg leading-6.5 tracking-[-0.012em]",
                  )}
                >
                  {title}
                </Title>
                {headerAside}
              </div>
              {description ? (
                <Description
                  className={cn(
                    "mt-1 text-og-fg-muted",
                    variant === "inline" ? "text-xs leading-4.5" : "text-sm",
                  )}
                >
                  {description}
                </Description>
              ) : null}
            </div>
            {closeButton ? <div className="-mt-0.5 -mr-2">{closeButton}</div> : null}
          </header>
        )}

        <div
          ref={bodyRef}
          data-slot="form-body"
          className={cn(
            "min-h-0 min-w-0",
            variant === "dialog" && "flex-1 overflow-y-auto px-6 pt-1 pb-6 @max-[26rem]/form:px-5",
            variant === "sheet" && "flex-1 overflow-y-auto px-6 py-6 @max-[26rem]/form:px-5",
            variant === "page" && cn(PAGE_FRAME, "flex-1 py-6 [&>*]:max-w-[640px]"),
            variant === "inline" && (plain ? "pb-4" : "px-5 pb-5"),
            bodyClassName,
          )}
        >
          <div className={cn("min-w-0", variant === "inline" && "max-w-[560px]")}>
            {loading ? <FieldPlaceholders count={loadingFields} /> : children}
            {errorBlock ? <div className={cn(children ? "mt-6" : null)}>{errorBlock}</div> : null}
          </div>
        </div>

        {footer === false ? null : (
          <footer
            ref={footerRef}
            className={cn(
              "flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-x-4 gap-y-3 border-t border-og-border",
              (variant === "dialog" || variant === "sheet") &&
                "px-6 py-4 @max-[26rem]/form:flex-col @max-[26rem]/form:items-stretch @max-[26rem]/form:px-5 max-sm:pb-[max(1rem,env(safe-area-inset-bottom))]",
              // On a phone the stacked buttons would cover a fifth of the
              // screen and the fields under them; there they follow the form.
              // Elsewhere they stick to the bottom of the visible area (see
              // usePageFooterAtScrollportEdge).
              variant === "page" &&
                "sticky bottom-[calc(-1*var(--og-form-footer-scroll-padding,0px))] z-10 bg-og-bg max-sm:static",
              variant === "inline" && (plain ? "py-3" : "px-5 py-3"),
            )}
          >
            {variant === "page" ? (
              <div className={cn(PAGE_FRAME, "py-4")}>
                <div className="flex w-full max-w-[640px] flex-wrap items-center justify-end gap-x-4 gap-y-3 @max-[26rem]/form:flex-col @max-[26rem]/form:items-stretch">
                  {start ? (
                    <div className="min-w-0 flex-1 basis-48 @max-[26rem]/form:flex-none @max-[26rem]/form:basis-auto">
                      {start}
                    </div>
                  ) : null}
                  {actions}
                </div>
              </div>
            ) : variant === "inline" ? (
              // The buttons end where the field column ends, not at the panel edge.
              <div className="flex w-full max-w-[560px] flex-wrap items-center justify-end gap-x-4 gap-y-3 mr-auto">
                {start ? <div className="min-w-0 flex-1 basis-48">{start}</div> : null}
                {actions}
              </div>
            ) : (
              <>
                {start ? (
                  <div className="min-w-0 flex-1 basis-48 @max-[26rem]/form:flex-none @max-[26rem]/form:basis-auto">
                    {start}
                  </div>
                ) : null}
                {actions}
              </>
            )}
          </footer>
        )}
      </form>
    </div>
  );
}

/**
 * A sticky `bottom: 0` footer sticks to its scroll container's padding edge,
 * not to the bottom of what is visible: in a scroller with bottom padding (the
 * sign-in pages' ConsentFrame, for example) it stopped that far above the
 * bottom, and the fields scrolled on below it. This lowers the footer by the
 * scroller's bottom padding so it rests on the visible edge, wherever a form
 * page is placed. At the end of the form it still sits right after the fields.
 */
function usePageFooterAtScrollportEdge(footerRef: RefObject<HTMLElement | null>, enabled: boolean) {
  // Before paint, so a stuck footer never shows a frame at the old height.
  useIsomorphicLayoutEffect(() => {
    const footer = footerRef.current;
    if (!enabled || !footer) return;
    const scroller = scrollContainerOf(footer);
    if (!scroller) return;
    const update = () =>
      footer.style.setProperty(
        "--og-form-footer-scroll-padding",
        getComputedStyle(scroller).paddingBottom,
      );
    update();
    // Padding follows breakpoints, which change with the scroller's size.
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(scroller);
    return () => {
      observer?.disconnect();
      footer.style.removeProperty("--og-form-footer-scroll-padding");
    };
  }, [footerRef, enabled]);
}

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/**
 * The nearest ancestor a sticky element sticks within, if any. Not <body> or
 * <html>: when the page itself scrolls, the viewport is the scroller, whatever
 * overflow the body reports.
 */
function scrollContainerOf(element: HTMLElement): HTMLElement | null {
  for (
    let node = element.parentElement;
    node && node !== document.body && node !== document.documentElement;
    node = node.parentElement
  ) {
    const style = getComputedStyle(node);
    if (/auto|scroll|hidden|overlay/.test(`${style.overflowX} ${style.overflowY}`)) return node;
  }
  return null;
}

/** Label and control placeholders, the shape of the fields that are loading. */
function FieldPlaceholders({ count }: { count: number }) {
  const msg = useOpenGeniText();
  return (
    <div
      role="status"
      aria-label={msg("formDialog.loading")}
      className="flex min-w-0 flex-col gap-6"
    >
      {Array.from({ length: count }, (_, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- fixed placeholders, never reordered
        <div key={index} aria-hidden="true" className="flex flex-col gap-2">
          <Skeleton className={cn("h-4 bg-og-surface-2", index % 2 ? "w-20" : "w-28")} />
          <Skeleton className="h-9 rounded-og-md bg-og-surface-2" />
        </div>
      ))}
    </div>
  );
}

/* ----------------------------------------------------------------------------
   FormDialog: the frame in a modal. 4 fields or fewer; use FormSheet for more.
   -------------------------------------------------------------------------- */

const DIALOG_WIDTH: Record<FormDialogSize, string> = {
  sm: "sm:max-w-[480px]",
  md: "sm:max-w-[560px]",
  lg: "sm:max-w-[640px]",
};

export interface FormOverlayProps extends Omit<FormFrameProps, "variant" | "onCancel"> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Optional trigger element, rendered with Radix `asChild`. */
  trigger?: ReactNode | undefined;
  /**
   * When false, only Cancel, Close or Escape close it. Use it on a step that
   * shows something once (a new API key). Outside clicks never discard typed
   * input either way.
   */
  dismissible?: boolean | undefined;
  onCancel?: (() => void) | undefined;
  /**
   * Where focus goes after closing. Defaults to the trigger, or to whatever
   * had focus when it opened (a button, or the ⋯ that owned a menu item).
   */
  onCloseAutoFocus?: ((event: Event) => void) | undefined;
}

/**
 * Where focus goes back to after an overlay opened from state closes: what had
 * focus when it opened, or, for a menu item (which closes with its menu), the
 * button that opened the menu.
 */
function focusReturnTarget(
  active: Element | null,
  content: HTMLElement | null,
): HTMLElement | null {
  if (!(active instanceof HTMLElement) || active === document.body || content?.contains(active)) {
    return null;
  }
  const menu = active.closest<HTMLElement>('[role="menu"]');
  const menuButtonId = menu?.getAttribute("aria-labelledby");
  const menuButton = menuButtonId ? document.getElementById(menuButtonId) : null;
  return menuButton ?? active;
}

/** Shared open/close rules for FormDialog and FormSheet. */
export function useFormOverlay({
  open,
  onOpenChange,
  dismissible = true,
  pending,
  onSubmitted,
  onCancel,
  onPendingChange,
  onCloseAutoFocus,
  hasTrigger = false,
}: Pick<
  FormOverlayProps,
  | "open"
  | "onOpenChange"
  | "dismissible"
  | "pending"
  | "onSubmitted"
  | "onCancel"
  | "onPendingChange"
  | "onCloseAutoFocus"
> & { hasTrigger?: boolean }) {
  const pendingRef = useRef(false);
  if (pending !== undefined) pendingRef.current = pending;
  const dirtyRef = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (open) dirtyRef.current = false;
  }, [open]);

  const handleOpenChange = (next: boolean) => {
    if (!next && pendingRef.current) return;
    onOpenChange(next);
  };

  return {
    contentRef,
    rootProps: { open, onOpenChange: handleOpenChange },
    contentProps: {
      ref: contentRef,
      onInput: () => {
        dirtyRef.current = true;
      },
      onOpenAutoFocus: (event: Event) => {
        const content = contentRef.current;
        // Radix only returns focus to a Trigger. Opened from state (a button,
        // a row menu), remember what had focus so closing goes back there.
        returnFocusRef.current = focusReturnTarget(document.activeElement, content);
        const target =
          content?.querySelector<HTMLElement>("[data-autofocus]") ??
          firstFormField(content?.querySelector('[data-slot="form-body"]') ?? null);
        if (!target) return;
        event.preventDefault();
        target.focus();
      },
      onPointerDownOutside: (event: Event) => {
        if (!dismissible || pendingRef.current || dirtyRef.current) event.preventDefault();
      },
      onEscapeKeyDown: (event: Event) => {
        if (pendingRef.current) event.preventDefault();
      },
      onCloseAutoFocus: (event: Event) => {
        onCloseAutoFocus?.(event);
        if (event.defaultPrevented || hasTrigger) return;
        const target = returnFocusRef.current;
        returnFocusRef.current = null;
        if (!target?.isConnected) return;
        event.preventDefault();
        target.focus({ preventScroll: true });
      },
    },
    frameProps: {
      onPendingChange: (next: boolean) => {
        pendingRef.current = next;
        onPendingChange?.(next);
      },
      onSubmitted: onSubmitted ?? (() => onOpenChange(false)),
      onCancel: onCancel ?? (() => onOpenChange(false)),
    },
  };
}

/** Above the chat's connect dialog (1000/1001 in session-capability.css). */
const ABOVE_OTHER_DIALOGS_Z_INDEX = 1100;

export function FormDialog({
  open,
  onOpenChange,
  trigger,
  size = "md",
  dismissible,
  onCloseAutoFocus,
  onSubmitted,
  onCancel,
  onPendingChange,
  className,
  aboveOtherDialogs,
  ...frame
}: FormOverlayProps & {
  size?: FormDialogSize;
  /**
   * Show above every other open dialog, including the chat's connect dialog
   * (which sits above host page chrome). For a prompt any open surface can
   * raise and that must be answered first, such as the admin passkey step-up.
   * Only the overlay and the dialog are raised: menus, selects and tooltips
   * opened from inside it still render at their own layer, so keep it to plain fields.
   */
  aboveOtherDialogs?: boolean | undefined;
}) {
  const layer = aboveOtherDialogs ? { zIndex: ABOVE_OTHER_DIALOGS_Z_INDEX } : undefined;
  const overlay = useFormOverlay({
    open,
    onOpenChange,
    dismissible,
    pending: frame.pending,
    onSubmitted,
    onCancel,
    onPendingChange,
    onCloseAutoFocus,
    hasTrigger: Boolean(trigger),
  });
  return (
    <DialogPrimitive.Root {...overlay.rootProps}>
      {trigger ? <DialogPrimitive.Trigger asChild>{trigger}</DialogPrimitive.Trigger> : null}
      <DialogContainedPortal>
        <ModalLayer
          className="fixed inset-0 z-50 bg-black/50 transition-colors duration-[120ms] starting:bg-transparent"
          style={layer}
        >
          <DialogPrimitive.Content
            {...overlay.contentProps}
            style={layer}
            {...(frame.description ? {} : { "aria-describedby": undefined })}
            className={cn(
              "fixed z-50 flex flex-col outline-hidden transition-opacity duration-[120ms] starting:opacity-0",
              "inset-x-0 bottom-0 max-h-[92dvh]",
              "sm:inset-x-auto sm:bottom-auto sm:top-[12vh] sm:left-1/2 sm:max-h-[76vh] sm:w-[calc(100vw-2rem)] sm:-translate-x-1/2",
              DIALOG_WIDTH[size],
            )}
          >
            <FormChromeContext.Provider value={DIALOG_CHROME}>
              <SectionFrameReset>
                <WindowBarTitleBoundary>
                  <FormFrame
                    variant="dialog"
                    {...frame}
                    {...overlay.frameProps}
                    className={cn("flex-1 max-sm:rounded-b-none max-sm:border-b-0", className)}
                  />
                </WindowBarTitleBoundary>
              </SectionFrameReset>
            </FormChromeContext.Provider>
          </DialogPrimitive.Content>
        </ModalLayer>
      </DialogContainedPortal>
    </DialogPrimitive.Root>
  );
}

/* ----------------------------------------------------------------------------
   FormPage and FormInline: the same frame without an overlay.
   -------------------------------------------------------------------------- */

/** A full-page create form, for example /automations/new. The footer sticks to the bottom. */
export function FormPage(props: Omit<FormFrameProps, "variant">) {
  return <FormFrame variant="page" {...props} />;
}

/** A form panel in the page flow. Keep it for one or two fields next to what they change. */
export function FormInline(props: Omit<FormFrameProps, "variant" | "leading" | "back">) {
  return <FormFrame variant="inline" showClose={false} {...props} />;
}
