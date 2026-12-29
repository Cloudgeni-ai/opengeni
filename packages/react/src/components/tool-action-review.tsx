import {
  ArrowLeftIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  CircleSlashIcon,
  FileTextIcon,
  InfoIcon,
  LoaderCircleIcon,
  MailIcon,
  MessagesSquareIcon,
  SendIcon,
  ShieldCheckIcon,
} from "lucide-react";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import type {
  ToolActionReview,
  ToolReviewDetailsPage,
  ToolReviewEdits,
  ToolReviewStatus,
} from "@opengeni/sdk";
import { TOOL_REVIEW_FIRST_MESSAGE_PATH } from "@opengeni/contracts/tool-review-presentation";
import { cn } from "../lib/cn";
import { SecretRefText } from "./secret-ref-chip";
import { useOpenGeniText, type OpenGeniText } from "../messages/runtime";
import {
  REVIEW_CLAMP_LINES,
  reviewConsequenceIcon,
  fitsBesideLabel,
  reviewFacts,
  reviewFieldLines,
  type ReviewConsequenceIcon,
  type ReviewSampleIcon,
} from "../approval-review-model";
import { ReviewChanges } from "../ui/review-changes";
import { toolActionTitleInWords, wordedToolActionReview } from "../tool-action-wording";
import { localTimes } from "../tool-review-local-times";
import {
  editedToolReview,
  toolReviewDraftEdits,
  useToolReviewEdit,
  type ToolReviewEdit,
} from "../tool-review-edit-model";
import {
  ClampedText,
  DecisionActions,
  DecisionButton,
  decisionCardClass,
  decisionCardPad,
  useDecisionFrame,
} from "./decision-card";
import { useDecisionPress, useDecisionRequest } from "./decision-press";
import { EditedText, EditNotes, EditReferences, EmailEditor } from "./tool-review-edit";

export type ToolReviewDetailsLoader = (
  review: ToolActionReview,
  path: string,
  offset: number,
) => Promise<ToolReviewDetailsPage>;

const statusText = (t: OpenGeniText): Record<ToolReviewStatus, string> => ({
  pending: t("toolActionReview.approvalNeeded"),
  approved: t("toolActionReview.approved"),
  executing: t("toolActionReview.approvedRunning"),
  completed: t("toolActionReview.approvedDone"),
  partial: t("toolActionReview.partlyDone"),
  unknown: t("toolActionReview.outcomeUnknown"),
  rejected: t("toolActionReview.declined"),
  cancelled: t("toolActionReview.cancelled"),
  expired: t("toolActionReview.expired"),
  revoked: t("toolActionReview.accessUnavailable"),
  blocked: t("toolActionReview.blocked"),
  stale: t("toolActionReview.noLongerValid"),
  failed: t("toolActionReview.failed"),
  unavailable: t("toolActionReview.detailsUnavailable"),
});
const statusDetail = (t: OpenGeniText): Partial<Record<ToolReviewStatus, string>> => ({
  unknown: t("toolActionReview.itMayHaveRunCheck"),
  rejected: t("toolActionReview.thisActionDidNotRun"),
  cancelled: t("toolActionReview.thisActionDidNotRun"),
  expired: t("toolActionReview.thisActionDidNotRun2"),
  revoked: t("toolActionReview.thisActionDidNotRun3"),
  stale: t("toolActionReview.theToolOrAccountChanged"),
  partial: t("toolActionReview.someOfItRanCheck"),
  failed: t("toolActionReview.theActionRanButReturned"),
});
type Tone = "waiting" | "ok" | "failed" | "muted";
const statusTone: Record<ToolReviewStatus, Tone> = {
  pending: "waiting",
  approved: "ok",
  executing: "ok",
  completed: "ok",
  partial: "failed",
  unknown: "failed",
  rejected: "muted",
  cancelled: "muted",
  expired: "muted",
  revoked: "muted",
  blocked: "muted",
  stale: "muted",
  failed: "failed",
  unavailable: "muted",
};
const toneText: Record<Tone, string> = {
  waiting: "text-og-fg-muted",
  ok: "text-og-fg-muted",
  failed: "text-og-status-failed",
  muted: "text-og-fg-muted",
};
/** Shown when an older request's saved values are gone: approval is impossible, decline is not. */
export const UNRECOVERABLE_TEXT = (t: OpenGeniText) => t("toolActionReview.theDetailsOfThisOlder");
const ACCOUNT_OWNER_TEXT = (t: OpenGeniText, name: string | undefined) =>
  name
    ? t("toolActionReview.onlyNameCanApprove", { name })
    : t("toolActionReview.onlyTheAccountOwnerCanApprove");

function StatusIcon({ status, busy }: { status: ToolReviewStatus; busy?: boolean }) {
  const className = "size-4";
  if (busy || status === "executing" || status === "approved")
    return <LoaderCircleIcon aria-hidden="true" className={cn(className, "animate-og-tw-spin")} />;
  if (status === "pending") return <ShieldCheckIcon aria-hidden="true" className={className} />;
  if (status === "completed") return <CheckIcon aria-hidden="true" className={className} />;
  if (statusTone[status] === "failed")
    return <CircleAlertIcon aria-hidden="true" className={className} />;
  return <CircleSlashIcon aria-hidden="true" className={className} />;
}

const ReviewFit = createContext(false);

/**
 * Inside it, a review card fits the height its container gives it. The card is
 * as tall as its review, and when that would not fit, only the review's facts
 * scroll: the title and the buttons stay in view. Without a bounded container
 * (the timeline) nothing changes.
 */
export function FitReviewsToRoom({ children }: { children: ReactNode }) {
  return <ReviewFit.Provider value>{children}</ReviewFit.Provider>;
}

/**
 * What the approval stack adds to the waiting card it shows: the ‹ 1 of N ›
 * pager at the end of its status line, and a decision that failed to send
 * (with a way to send it again) above its buttons. Cards outside a stack
 * (the timeline) have neither.
 */
export type ApprovalStackChrome = {
  pager?: ReactNode;
  failure?: ReactNode;
  /** Every action still waiting here, by its id. */
  waiting?: readonly string[] | undefined;
};
const ApprovalStack = createContext<ApprovalStackChrome | null>(null);

export function ApprovalStackChromeProvider({
  value,
  children,
}: {
  value: ApprovalStackChrome;
  children: ReactNode;
}) {
  return <ApprovalStack.Provider value={value}>{children}</ApprovalStack.Provider>;
}

/**
 * Only the bounded approval stack scrolls. Watch the contents too: expanding
 * a value can change the scroll range without resizing the viewport.
 *
 * Each edge with more to read says so outside the scrolling area, so nothing
 * covers or fades the review's own text and controls, and the cue shows even
 * where the edge falls on a gap or scrollbars are hidden: a line under the
 * title while some of the review is above, and a line with "More below" before
 * the buttons while some is below. While the review scrolls, both keep their
 * room at either end, so reaching the top or the end moves nothing.
 *
 * The cues take their room from the review, so whether it scrolls is decided
 * against the room it would have without them. Otherwise a review that fits
 * only without them would keep scrolling, and keep them, once they showed.
 */
function ReviewScroller({
  children,
  className,
  titleId,
}: {
  children: ReactNode;
  className: string;
  titleId: string | undefined;
}) {
  const t = useOpenGeniText();
  const ref = useRef<HTMLDivElement>(null);
  const aboveRef = useRef<HTMLDivElement>(null);
  const belowRef = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ scrolls: false, above: false, below: false });
  useLayoutEffect(() => {
    const body = ref.current!;
    const measure = () => {
      const overflow = body.scrollHeight - body.clientHeight;
      const cues =
        (aboveRef.current?.getBoundingClientRect().height ?? 0) +
        (belowRef.current?.getBoundingClientRect().height ?? 0);
      const scrolls = overflow - cues > 1;
      const above = scrolls && body.scrollTop > 1;
      const below = scrolls && overflow - body.scrollTop > 1;
      setEdges((prev) =>
        prev.scrolls === scrolls && prev.above === above && prev.below === below
          ? prev
          : { scrolls, above, below },
      );
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(body);
    observer?.observe(body.firstElementChild!);
    body.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer?.disconnect();
      body.removeEventListener("scroll", measure);
    };
  }, []);
  const scrollable = edges.scrolls;
  return (
    <>
      {scrollable ? (
        <div
          ref={aboveRef}
          aria-hidden="true"
          data-og-review-edge="above"
          data-og-more={edges.above ? "" : undefined}
          className={cn("h-px shrink-0", edges.above ? "bg-og-border" : "bg-transparent")}
        />
      ) : null}
      <div className="og-review-scroll-frame flex min-h-0 min-w-0 flex-col">
        <div
          ref={ref}
          data-og-review-body=""
          className={cn(
            "min-h-0 min-w-0 overflow-y-auto overscroll-contain outline-hidden",
            className,
          )}
          role={scrollable ? "group" : undefined}
          aria-labelledby={scrollable ? titleId : undefined}
          tabIndex={scrollable ? 0 : undefined}
          style={{ scrollPaddingBlock: "min(24px, 25%)" }}
        >
          <div>{children}</div>
        </div>
      </div>
      {scrollable ? (
        // What is below is read in place by assistive technology; the cue is visual.
        <div
          ref={belowRef}
          aria-hidden="true"
          data-og-review-edge="below"
          data-og-more={edges.below ? "" : undefined}
          className={cn(
            "flex min-w-0 shrink-0 items-center gap-1 border-t pt-2 text-og-xs leading-5 text-og-fg-muted",
            decisionCardPad,
            edges.below ? "border-og-border" : "invisible border-transparent",
          )}
        >
          <span className="min-w-0 truncate">{t("humanInputModel.moreBelow")}</span>
          <ChevronDownIcon className="size-3.5 shrink-0" />
        </div>
      ) : null}
    </>
  );
}

/**
 * Card chrome shared by the review, its loading state and its load failure:
 * a quiet status line, the action as the heading, the facts, then the
 * buttons. Only the facts give up height when the card must fit its room.
 */
export function ToolReviewFrame({
  tone,
  icon,
  eyebrow,
  title,
  titleId,
  subtitle,
  children,
  footer,
  bare = false,
  ...rest
}: {
  tone: Tone;
  icon: ReactNode;
  /** The state of the action ("Approval needed", "Approved · running"). */
  eyebrow: ReactNode;
  title: ReactNode;
  titleId?: string | undefined;
  subtitle?: ReactNode;
  children?: ReactNode;
  /** Usually a `DecisionActions` row. */
  footer?: ReactNode;
  bare?: boolean | undefined;
} & Omit<HTMLAttributes<HTMLElement>, "title">) {
  const waiting = tone === "waiting";
  const around = useDecisionFrame();
  const frame = bare ? null : around;
  // A frame scrolls the whole card under its buttons, title and all.
  const fit = useContext(ReviewFit) && !bare && !frame;
  const stack = useContext(ApprovalStack);
  const chrome = bare ? null : stack;
  const pad = frame?.pad ?? decisionCardPad;
  const hasFooter = Boolean(footer || chrome?.failure);
  return (
    <article
      aria-labelledby={titleId}
      {...rest}
      className={cn(
        "min-w-0 text-og-fg",
        fit && "flex min-h-0 flex-col",
        frame && "flex flex-col",
        !bare &&
          (waiting
            ? (frame?.surface ?? decisionCardClass)
            : "og-root @container/decision overflow-hidden rounded-og-lg border border-og-border bg-og-surface-1"),
        rest.className,
      )}
    >
      <header
        className={cn(
          "flex min-w-0 flex-col",
          fit && "shrink-0",
          fit && children && "pb-3",
          bare ? "pb-1" : cn(pad, "pt-3.5", !children && !hasFooter && "pb-4"),
        )}
      >
        {/* The quiet status line: the state of the action and its account,
            with the stack's pager at its end. */}
        <div className="flex min-h-6 min-w-0 items-center gap-2" data-og-review-status-line="">
          <p className="m-0 flex min-w-0 flex-1 items-center gap-1.5 text-og-xs leading-5 text-og-fg-muted">
            {waiting ? (
              <span
                aria-hidden="true"
                className="size-1.5 shrink-0 rounded-full bg-og-status-waiting"
              />
            ) : (
              <span
                aria-hidden="true"
                className={cn("inline-flex shrink-0 [&_svg]:size-3.5", toneText[tone])}
              >
                {icon}
              </span>
            )}
            <span
              className={cn("shrink-0 font-medium", toneText[tone])}
              role="status"
              aria-live="polite"
            >
              {eyebrow}
            </span>
            {subtitle ? (
              <>
                <span aria-hidden="true" className="shrink-0">
                  ·
                </span>
                <span className="min-w-0 truncate">{subtitle}</span>
              </>
            ) : null}
          </p>
          {chrome?.pager}
        </div>
        <h3
          tabIndex={-1}
          id={titleId}
          className={
            frame
              ? cn(frame.title, "mt-1")
              : "m-0 mt-1 break-words text-og-md font-semibold leading-snug text-balance text-og-fg outline-hidden"
          }
        >
          {title}
        </h3>
      </header>
      {children && fit ? (
        <ReviewScroller titleId={titleId} className={cn(decisionCardPad, !hasFooter && "pb-4")}>
          {children}
        </ReviewScroller>
      ) : children ? (
        <div
          className={cn("min-w-0", bare ? "pt-2" : cn(pad, "pt-3", !hasFooter && "pb-4"))}
          data-og-review-body=""
        >
          {children}
        </div>
      ) : null}
      {hasFooter ? (
        <footer
          className={cn(
            "min-w-0",
            fit && "shrink-0",
            bare ? "pt-3" : (frame?.footer ?? cn(decisionCardPad, "pb-3.5 pt-3")),
          )}
        >
          {chrome?.failure ? <div className="mb-3">{chrome.failure}</div> : null}
          {footer}
        </footer>
      ) : null}
    </article>
  );
}

const linkButton =
  "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40 inline-flex min-h-8 items-center gap-1 rounded-og-sm text-left text-og-sm text-og-fg underline decoration-og-border-strong underline-offset-4 hover:decoration-current [@media(pointer:coarse)]:min-h-11";

const SAMPLE_ICONS: Record<ReviewSampleIcon, typeof MailIcon> = {
  mail: MailIcon,
  conversation: MessagesSquareIcon,
  record: FileTextIcon,
};
const CONSEQUENCE_ICONS: Record<ReviewConsequenceIcon, typeof MailIcon> = {
  irreversible: CircleAlertIcon,
  external: SendIcon,
  note: InfoIcon,
};

/**
 * One calm line about what approving does: an icon that says what kind of
 * consequence it is (it can't be undone, it reaches outside, or a plain
 * note), never a change of the card's layout or a red button.
 */
function ConsequenceLine({ review, text }: { review: ToolActionReview; text: string }) {
  const t = useOpenGeniText();
  const kind = reviewConsequenceIcon(review);
  const Icon = CONSEQUENCE_ICONS[kind];
  return (
    <div className="flex min-w-0 items-start gap-2" data-og-review-consequence={kind}>
      <Icon
        aria-hidden="true"
        className={cn(
          "mt-[0.2em] size-4 shrink-0",
          kind === "note" ? "text-og-fg-subtle" : "text-og-status-waiting",
        )}
      />
      <div className="min-w-0 flex-1 leading-relaxed text-og-fg">
        <ClampedText
          lines={REVIEW_CLAMP_LINES}
          showAll={t("toolActionReview.showAll")}
          showLess={t("toolActionReview.showLess")}
          className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]"
        >
          {text}
        </ClampedText>
      </div>
    </div>
  );
}

/**
 * The facts of one saved action, in the card's order: the records it acts
 * on, what approving does, the other effects, then its values (label over
 * value).
 */
function ReviewFacts({
  review,
  onViewDetails,
  showStatusDetail,
  parts,
}: {
  review: ToolActionReview;
  onViewDetails?: ((path: string) => void) | undefined;
  showStatusDetail: boolean;
  /** The text of the fields the person changed, by their path. */
  parts?: ReturnType<typeof editedToolReview>["parts"] | undefined;
}) {
  const t = useOpenGeniText();
  const framed = useDecisionFrame() !== null;
  const canOpen = Boolean(onViewDetails && review.detailsAvailable);
  const { selection, samples, moreSamples, sampleIcon, shown, hiddenFields, effects } = reviewFacts(
    canOpen ? review : { ...review, detailsAvailable: false },
  );
  // A decided action says what became of it; a waiting one what approving does.
  const statusNote = showStatusDetail
    ? review.status === "blocked"
      ? t("toolActionReview.reasonItDidNotRun", {
          reason: review.reason || t("toolActionReview.yourPermissionSettingsBlockThis"),
        })
      : statusDetail(t)[review.status]
    : undefined;
  const consequence = statusNote ? undefined : review.consequence?.trim() || undefined;
  const SampleIcon = SAMPLE_ICONS[sampleIcon];
  const count = review.selectionCount ?? 0;
  const noun =
    review.selectionKind === "threads"
      ? count === 1
        ? "conversation"
        : "conversations"
      : count === 1
        ? "message"
        : "messages";
  const wasEdited = review.edited === true && review.status !== "pending";
  const hasContent =
    statusNote ||
    wasEdited ||
    consequence ||
    effects.length ||
    selection ||
    shown.length ||
    hiddenFields > 0 ||
    samples.length;
  if (!hasContent) return null;
  return (
    <div className="flex min-w-0 flex-col gap-3 text-og-sm">
      {statusNote ? <p className="m-0 leading-relaxed text-og-fg-muted">{statusNote}</p> : null}
      {wasEdited ? (
        <p className="m-0 leading-relaxed text-og-fg-muted" data-og-review-was-edited="">
          {t("toolActionReview.edit.wasEdited")}
        </p>
      ) : null}
      {samples.length > 0 || (selection && canOpen && count > 0) ? (
        <div className="min-w-0" data-og-review-samples="">
          {samples.length > 0 ? (
            <>
              {/* The named records sit together in one quiet box, one row each,
                  each led by a small icon tile. */}
              <ul
                className="m-0 list-none divide-y divide-og-border overflow-hidden rounded-og-md bg-og-fg/[0.035] p-0"
                aria-label={t("toolActionReview.includes")}
              >
                {samples.map((sample) => (
                  <li
                    key={sample.id}
                    className="flex min-w-0 items-center gap-3 px-3 py-2.5"
                    data-og-sample-unread={sample.unread}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "grid size-9 shrink-0 place-items-center rounded-og-sm border border-og-border bg-og-surface-1",
                        sample.unread ? "text-og-status-waiting" : "text-og-fg-muted",
                      )}
                    >
                      {sample.unread ? (
                        <CircleAlertIcon className="size-4" data-og-sample-icon="unread" />
                      ) : (
                        <SampleIcon className="size-4" data-og-sample-icon={sampleIcon} />
                      )}
                    </span>
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                      <span className="line-clamp-2 text-og-sm font-medium text-og-fg">
                        {sample.title}
                      </span>
                      {/* Never cut: a sender's address stands with the name, which could be anyone's. */}
                      {sample.subtitle ? (
                        <span className="block text-og-xs text-og-fg-muted">{sample.subtitle}</span>
                      ) : null}
                    </span>
                  </li>
                ))}
              </ul>
              {moreSamples > 0 ? (
                <p className="m-0 mt-1.5 text-og-xs text-og-fg-muted" data-og-review-more="">
                  {t("toolActionReview.and")} {moreSamples.toLocaleString(t.locale)}{" "}
                  {t("toolActionReview.more")}
                </p>
              ) : null}
            </>
          ) : null}
          {selection && canOpen && count > 0 ? (
            <button
              type="button"
              className={cn(linkButton, samples.length > 0 && "mt-1")}
              data-review-path={selection.path}
              onClick={() => onViewDetails!(selection.path)}
            >
              {count === 1
                ? t("toolActionReview.viewTheNoun", { noun })
                : t("toolActionReview.viewAllLocalestringNoun", {
                    localeString: count.toLocaleString(t.locale),
                    noun,
                  })}
              <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
      {consequence ? <ConsequenceLine review={review} text={consequence} /> : null}
      {effects.length > 0 ? (
        <ul className="m-0 list-none space-y-1 p-0" aria-label={t("toolActionReview.alsoChanges")}>
          {effects.map((effect) => (
            <li key={effect} className="flex items-start gap-2 text-og-fg">
              <span
                aria-hidden="true"
                className="mt-[0.55em] size-1 shrink-0 rounded-full bg-og-fg-muted"
              />
              <span className="min-w-0 break-words">{effect}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {shown.length > 0 ? (
        <dl className="m-0 min-w-0 space-y-3">
          {shown.map((field) => (
            <div
              key={field.path}
              className={cn(
                "min-w-0",
                framed &&
                  fitsBesideLabel(field) &&
                  "grid grid-cols-[82px_minmax(0,1fr)] items-baseline gap-3 @max-[320px]/decision:block [&>dd]:mt-0",
              )}
              data-og-review-field=""
            >
              <dt className="m-0 break-words text-og-xs text-og-fg-muted">{field.label}</dt>
              <dd className="m-0 mt-0.5 min-w-0 whitespace-pre-wrap break-words text-og-fg [overflow-wrap:anywhere]">
                {field.protected ? (
                  <span className="text-og-fg-muted">{t("toolActionReview.hidden")}</span>
                ) : field.truncated && canOpen ? (
                  <button
                    type="button"
                    data-review-path={field.path}
                    aria-label={t("toolActionReview.viewLabelPreview", {
                      label: field.label,
                      preview: field.preview,
                    })}
                    onClick={() => onViewDetails!(field.path)}
                    className={cn(linkButton, "max-w-full")}
                  >
                    <span
                      className={cn(
                        "min-w-0 break-words [overflow-wrap:anywhere]",
                        field.path === TOOL_REVIEW_FIRST_MESSAGE_PATH
                          ? "line-clamp-16"
                          : "line-clamp-6",
                      )}
                    >
                      <SecretRefText text={field.preview} linkable={false} />
                    </span>
                    <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  </button>
                ) : countedChange(review, field) ? (
                  <ChangeCount text={field.preview} />
                ) : (
                  <ClampedText
                    lines={reviewFieldLines(field)}
                    showAll={t("toolActionReview.showAll")}
                    showLess={t("toolActionReview.showLess")}
                  >
                    {parts?.[field.path] ? (
                      <EditedText parts={parts[field.path]!} />
                    ) : (
                      <SecretRefText text={field.preview} />
                    )}
                  </ClampedText>
                )}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {hiddenFields > 0 ? (
        <p className="m-0 text-og-xs text-og-fg-muted">
          {hiddenFields === 1
            ? t("toolActionReview.n1MoreValue")
            : t("toolActionReview.hiddenfieldsMoreValues", { hiddenFields })}
          {canOpen ? ` ${t("toolActionReview.inDetails")}` : null}
        </p>
      ) : null}
    </div>
  );
}

/** "+6 −2 lines", "+1 item", "−3 lines": how much a field's text changes. */
const CHANGE_COUNT = /^(\+[\d,]+)?(?: ?(−[\d,]+))? (lines?|items?)$/u;

/** A card line that counts one of the review's own text or list changes. */
const countedChange = (review: ToolActionReview, field: { label: string; preview: string }) =>
  CHANGE_COUNT.test(field.preview) &&
  /\d/.test(field.preview) &&
  (review.changes ?? []).some(
    (change) => change.format !== "value" && change.label === field.label,
  );

/** A change count with its additions and removals in the diff's colours. */
function ChangeCount({ text }: { text: string }) {
  const [, added, removed, unit] = CHANGE_COUNT.exec(text) ?? [];
  return (
    <span className="tabular-nums">
      {added ? <span className="text-og-status-idle">{added}</span> : null}
      {added && removed ? " " : null}
      {removed ? <span className="text-og-danger">{removed}</span> : null}{" "}
      <span className="text-og-fg-muted">{unit}</span>
    </span>
  );
}

/** The record changed after the version the update expects. */
function ChangedSinceNotice() {
  const t = useOpenGeniText();
  return (
    <div
      role="status"
      className="flex min-w-0 items-start gap-2 text-og-sm leading-relaxed"
      data-og-review-stale=""
    >
      <CircleAlertIcon
        className="mt-[0.2em] size-4 shrink-0 text-og-status-waiting"
        aria-hidden="true"
      />
      <p className="m-0 min-w-0">
        <span className="font-medium text-og-fg">
          {t("toolActionReview.changedSinceRequested")}
        </span>
        <span className="block text-og-fg-muted">
          {t("toolActionReview.changedSinceRequestedDetail")}
        </span>
      </p>
    </div>
  );
}

/** The one view of what an update changes, shared with every other update approval. */
export { ReviewChanges as ToolReviewChanges } from "../ui/review-changes";

export function DeclineButton({
  busy,
  submitting,
  label,
  onClick,
  request,
  primary = false,
}: {
  busy: boolean;
  submitting: boolean;
  label?: string | undefined;
  onClick: () => void;
  /** What this declines, for a card outside an approval surface. */
  request?: unknown;
  /** Leads the row, when declining is the expected answer. */
  primary?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  const press = useDecisionPress(["reject", useDecisionRequest(request)], onClick);
  return (
    <DecisionButton
      kind={primary ? "primary" : "secondary"}
      disabled={busy}
      busy={submitting}
      {...press}
    >
      {submitting ? t("toolActionReview.declining") : (label ?? t("toolActionReview.decline"))}
    </DecisionButton>
  );
}

/** A host's own plain reason is the explanation itself; a coded one says why the action asks first. */
const reasonExplains = (review: ToolActionReview) =>
  review.approvedBy !== "account_owner" && !review.reasonCode && review.reason.trim() !== "";

/**
 * Everything of a review between its title and its buttons, with the fields to
 * edit it in while the person does. No frame and no scrolling of its own.
 */
export function ToolReviewBody({
  review: saved,
  edit,
  busy,
  canApprove,
  actionable,
  notice,
  onViewDetails,
}: {
  /** In the host's words (`wordedToolActionReview`). */
  review: ToolActionReview;
  edit: ToolReviewEdit | null;
  busy: boolean;
  canApprove: boolean;
  actionable: boolean;
  notice?: string | undefined;
  onViewDetails?: ((path: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  const { review, parts } = editedToolReview(t, saved, edit);
  return (
    <>
      {/* Why only Decline is offered, from what the review states. Offering
          just Decline says nothing about the action's age. A host's own plain
          reason, shown beside Decline, stands alone; a coded one gets the
          neutral line, as does a review with no reason. */}
      {actionable && !canApprove && !reasonExplains(review) ? (
        <p className="m-0 mb-3 text-og-sm leading-relaxed text-og-fg">
          {review.approvedBy === "account_owner"
            ? ACCOUNT_OWNER_TEXT(t, review.accountOwnerLabel)
            : t("toolActionReview.declineOnly")}
        </p>
      ) : null}
      {actionable && canApprove && review.approvedBy === "you" ? (
        <p className="m-0 mb-3 text-og-sm leading-relaxed text-og-fg">
          {t("toolActionReview.onlyYouCanApprove")}
        </p>
      ) : null}
      {actionable && review.changedSinceRequested ? (
        <div className="mb-3">
          <ChangedSinceNotice />
        </div>
      ) : null}
      {edit ? <EditNotes edit={edit} disabled={busy} /> : null}
      {edit?.editing ? (
        <>
          <EmailEditor review={saved} edit={edit} disabled={busy} />
          <EditReferences edit={edit} />
        </>
      ) : null}
      <ReviewFacts
        review={review}
        parts={parts}
        onViewDetails={onViewDetails}
        showStatusDetail={review.status !== "pending"}
      />
      {actionable && notice ? <ReviewNotice className="mt-2">{notice}</ReviewNotice> : null}
    </>
  );
}

function ReviewNotice({ className, children }: { className: string; children: ReactNode }) {
  return (
    <p
      className={cn("m-0 text-og-xs leading-relaxed text-og-fg-subtle", className)}
      data-og-review-notice=""
    >
      {children}
    </p>
  );
}

/**
 * One host-neutral review. The action itself never changes: a person's own
 * version of an email goes with the approval as `edits`.
 */
export function ToolActionReviewCard({
  review: savedReview,
  onApprove,
  onApproveEdited,
  onReject,
  submitting,
  disabled,
  onViewDetails,
  pendingLabel,
  rejectLabel,
  bare,
  notice,
  noticeByButtons = false,
  approvingLabel,
  interruptible,
  standing,
  loading = false,
}: {
  review: ToolActionReview;
  onApprove?: (() => void) | undefined;
  /**
   * Approve the person's own version: send `edits` with the decision. An
   * email the server lets them edit (`review.editable`) has an Edit button
   * only when this is given, so a host that can't send edits never approves
   * the agent's text over theirs.
   */
  onApproveEdited?: ((edits: ToolReviewEdits) => void) | undefined;
  onReject?: (() => void) | undefined;
  submitting?: "approve" | "reject" | null | undefined;
  disabled?: boolean | undefined;
  onViewDetails?: ((path: string) => void) | undefined;
  pendingLabel?: string | undefined;
  rejectLabel?: string | undefined;
  /** Render without card chrome, e.g. inside an expanded timeline row. */
  bare?: boolean | undefined;
  /** One short line about what approving involves, under the facts. */
  notice?: string | undefined;
  /**
   * Keep `notice` in sight right above the buttons, for a line that says what
   * pressing them does. While the person edits it stays under the facts, so
   * their text gets the room.
   */
  noticeByButtons?: boolean | undefined;
  /** The approve button's words while it works, instead of "Approving…". */
  approvingLabel?: string | undefined;
  /**
   * While approving waits on the person elsewhere (a provider's window), both
   * buttons stay pressable: pressing again stops that wait.
   */
  interruptible?: boolean | undefined;
  /** A second way to approve, under the buttons, with what it changes from then on. */
  standing?: { label: string; description: string; onApprove: () => void } | undefined;
  /**
   * The review is still being read: the card shows what the call itself
   * says, and Approve waits (disabled) until the review arrives. Decline
   * stays available.
   */
  loading?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  // In a frame only the buttons stay in sight; the rest is read in its place.
  const around = useDecisionFrame();
  const frame = around !== null && !bare;
  // The host's words for the action, its fields, the reason and the button.
  const review = useMemo(() => wordedToolActionReview(savedReview, t), [savedReview, t]);
  const edit = useToolReviewEdit(savedReview, {
    enabled: Boolean(onApprove && onApproveEdited && !loading),
    waiting: useContext(ApprovalStack)?.waiting,
  });
  const titleId = useId();
  // Approving is for the action as reviewed, so its digest is part of it.
  const approvePress = useDecisionPress(
    ["approve", useDecisionRequest(savedReview.id), savedReview.actionDigest],
    () => {
      const version = edit?.resolve() ?? { ok: true as const, edits: null };
      if (!version.ok) return;
      if (version.edits) onApproveEdited!(version.edits);
      else onApprove?.();
    },
  );
  const canApprove = review.availableActions.includes("approve") && !!onApprove;
  const canReject = review.availableActions.includes("reject") && !!onReject;
  const actionable = review.status === "pending" && (canApprove || canReject);
  const busy = Boolean(disabled || (submitting && !interruptible));
  const tone: Tone = statusTone[review.status];
  const eyebrow = submitting
    ? submitting === "approve"
      ? t("toolActionReview.approving")
      : t("toolActionReview.declining")
    : review.status === "pending"
      ? (pendingLabel ?? statusText(t).pending)
      : statusText(t)[review.status];
  const detailsLink =
    review.detailsAvailable && onViewDetails && !loading ? (
      <button
        type="button"
        className="inline-flex min-h-8 items-center rounded-og-sm text-og-sm text-og-fg-muted underline decoration-og-border-strong underline-offset-4 hover:text-og-fg hover:decoration-current [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
        data-review-path=""
        onClick={() => onViewDetails("")}
      >
        {t("toolActionReview.details")}
      </button>
    ) : null;
  const reason = review.reason.trim();
  const declineOnly = actionable && !canApprove;
  const lead =
    detailsLink || reason || loading ? (
      <>
        {loading ? (
          <span
            role="status"
            className="inline-flex min-w-0 items-center gap-1.5 text-og-xs text-og-fg-subtle"
          >
            <LoaderCircleIcon aria-hidden="true" className="size-3.5 shrink-0 animate-og-tw-spin" />
            {t("approvalSurface.loadingActionDetails")}
          </span>
        ) : null}
        {detailsLink}
        {reason ? (
          // Beside a lone Decline a plain reason is what the person
          // reads, so it is the card's body text, not a quiet aside.
          <span
            className={cn(
              "min-w-0 leading-relaxed",
              declineOnly && reasonExplains(review)
                ? "text-og-sm text-og-fg"
                : "text-og-xs text-og-fg-muted",
            )}
          >
            {reason}
          </span>
        ) : null}
      </>
    ) : null;
  const standingScrolls = frame && around?.standingScrolls === true;
  const standingChoice =
    standing && canApprove && !review.changedSinceRequested ? (
      <StandingApprovalChoice {...standing} request={savedReview.id} disabled={busy || loading} />
    ) : null;
  const noticePinned = Boolean(notice && noticeByButtons && canApprove && !edit?.editing);
  return (
    <ToolReviewFrame
      tone={tone}
      icon={<StatusIcon status={review.status} busy={Boolean(submitting)} />}
      eyebrow={eyebrow}
      title={review.title}
      titleId={titleId}
      subtitle={review.accountLabel}
      bare={bare}
      aria-busy={Boolean(submitting) || loading}
      data-og-tool-review=""
      data-og-tool-review-loading={loading ? "" : undefined}
      data-review-status={review.status}
      footer={
        actionable ? (
          <>
            {noticePinned ? <ReviewNotice className="mb-3">{notice}</ReviewNotice> : null}
            <DecisionActions pair lead={frame ? undefined : lead}>
              {canReject ? (
                <DeclineButton
                  busy={busy}
                  submitting={submitting === "reject"}
                  label={rejectLabel}
                  onClick={onReject!}
                  request={savedReview.id}
                  primary={Boolean(review.changedSinceRequested)}
                />
              ) : null}
              {edit ? (
                <DecisionButton
                  disabled={busy}
                  onClick={edit.editing ? edit.finish : edit.start}
                  aria-expanded={edit.editing}
                  data-og-review-edit-toggle=""
                >
                  {edit.editing ? t("toolActionReview.edit.done") : t("toolActionReview.edit")}
                </DecisionButton>
              ) : null}
              {canApprove ? (
                <DecisionButton
                  kind={review.changedSinceRequested ? "secondary" : "primary"}
                  disabled={busy || loading}
                  busy={submitting === "approve"}
                  {...approvePress}
                  data-og-review-approve=""
                >
                  {submitting === "approve"
                    ? (approvingLabel ?? t("toolActionReview.approving"))
                    : review.approveLabel}
                </DecisionButton>
              ) : null}
            </DecisionActions>
            {standingScrolls ? null : frame && standingChoice ? (
              // Its explanation stands nearer to it than to what the card has below.
              <div className="pb-3">{standingChoice}</div>
            ) : (
              standingChoice
            )}
          </>
        ) : undefined
      }
    >
      <ToolReviewBody
        review={review}
        edit={edit}
        busy={busy}
        canApprove={canApprove}
        actionable={actionable}
        notice={noticePinned ? undefined : notice}
        onViewDetails={loading ? undefined : onViewDetails}
      />
      {!actionable && detailsLink ? <div className="mt-2">{detailsLink}</div> : null}
      {actionable && frame && lead ? (
        <div className="mt-3 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">{lead}</div>
      ) : null}
      {actionable && standingScrolls ? standingChoice : null}
    </ToolReviewFrame>
  );
}

/** The quiet second yes under an action's buttons, and what it changes. */
function StandingApprovalChoice({
  label,
  description,
  request,
  disabled,
  onApprove,
}: {
  label: string;
  description: string;
  request: string;
  disabled: boolean;
  onApprove: () => void;
}) {
  const descriptionId = useId();
  const press = useDecisionPress(["approve standing", useDecisionRequest(request)], onApprove);
  return (
    <div
      className="mt-3 flex min-w-0 flex-col items-start gap-0.5 border-t border-og-border pt-2.5"
      data-og-review-standing=""
    >
      <button
        type="button"
        disabled={disabled}
        aria-describedby={descriptionId}
        {...press}
        className="inline-flex min-h-8 items-center rounded-og-sm text-left text-og-sm font-medium text-og-fg underline decoration-og-border-strong underline-offset-4 hover:decoration-current disabled:cursor-not-allowed disabled:opacity-55 [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
      >
        {label}
      </button>
      <p id={descriptionId} className="m-0 text-og-xs leading-relaxed text-og-fg-muted">
        {description}
      </p>
    </div>
  );
}

/** Full-page detail content: hosts choose navigation, never a nested scrolling panel. */
export function ToolActionReviewDetails({
  review,
  path: initialPath = "",
  load,
  onBack,
  manageFocus = true,
}: {
  review: ToolActionReview;
  path?: string;
  load: ToolReviewDetailsLoader;
  onBack: () => void;
  /** Hosts rendering simultaneous previews can retain their own focus. */
  manageFocus?: boolean;
}) {
  const t = useOpenGeniText();
  const version = toolReviewDraftEdits(review.id);
  const ownVersion = review.status === "pending" && (!version.ok || version.edits !== null);
  const frame = useDecisionFrame();
  // An update leads with what it changes; the values sent stay one tap away.
  const worded = useMemo(() => wordedToolActionReview(review, t), [review, t]);
  const changes = initialPath === "" ? (worded.changes ?? []) : [];
  const otherFields = changes.length > 0 ? (review.otherFields ?? []) : [];
  // Open while some fields it sets show only as sent, until the person toggles it.
  const [sentToggled, setSentToggled] = useState<boolean | null>(null);
  const showSent = sentToggled ?? (changes.length === 0 || otherFields.length > 0);
  const [path, setPath] = useState(initialPath);
  const [trail, setTrail] = useState<Array<{ path: string; label: string }>>([]);
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<ToolReviewDetailsPage | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusedOnce = useRef(false);
  useEffect(() => {
    if (page && manageFocus && !focusedOnce.current) {
      focusedOnce.current = true;
      heading.current?.focus({ preventScroll: true });
      heading.current?.scrollIntoView({ block: "start" });
    }
  }, [page, manageFocus]);
  useEffect(() => {
    let active = true;
    setPage(null);
    setError(false);
    void load(review, path, offset).then(
      (value) => {
        if (!active) return;
        if (
          value.actionDigest !== review.actionDigest ||
          value.id !== review.id ||
          value.path !== path
        ) {
          setError(true);
          return;
        }
        setPage(value);
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [review, path, offset, load, retry]);
  const local = useMemo(() => localTimes(page?.times, t), [page, t]);
  const open = (next: string, label: string) => {
    setTrail((value) => [...value, { path, label }]);
    setPath(next);
    setOffset(0);
  };
  const up = () => {
    const previous = trail.at(-1);
    setTrail((value) => value.slice(0, -1));
    setPath(previous?.path ?? initialPath);
    setOffset(0);
  };
  return (
    <section
      className={
        frame
          ? cn(frame.surface, frame.pad, "pt-1 pb-5")
          : "og-root mx-auto w-full max-w-3xl px-4 py-5 text-og-fg sm:px-6"
      }
      data-og-review-details=""
    >
      <button
        type="button"
        onClick={onBack}
        className={cn(
          "inline-flex min-h-11 items-center gap-2 rounded-og-md pr-2 text-og-sm text-og-fg-muted hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40",
          frame ? "mb-1" : "mb-4",
        )}
      >
        <ArrowLeftIcon className="size-4" aria-hidden="true" />
        {t("toolActionReview.backToReview")}
      </button>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <h2
          ref={heading}
          tabIndex={-1}
          className={
            frame?.title ??
            "m-0 min-w-0 break-words text-og-md font-semibold outline-hidden [overflow-wrap:anywhere]"
          }
        >
          {toolActionTitleInWords(t, review.toolName, review.title)}
        </h2>
        {review.changeKind === "create" || review.changeKind === "delete" ? (
          <span
            className={cn(
              "inline-flex h-5 shrink-0 items-center rounded-full border px-2 text-og-xs font-medium",
              review.changeKind === "create"
                ? "border-og-status-idle/30 text-og-status-idle"
                : "border-og-danger/30 text-og-danger",
            )}
            data-og-review-change-kind={review.changeKind}
          >
            {review.changeKind === "create"
              ? t("toolActionReview.changeKind.create")
              : t("toolActionReview.changeKind.delete")}
          </span>
        ) : null}
      </div>
      {review.accountLabel ? (
        <p className="m-0 mt-1 text-og-sm text-og-fg-muted">{review.accountLabel}</p>
      ) : null}
      {changes.length > 0 ? null : (
        <p className="m-0 mt-2 text-og-xs text-og-fg-subtle">
          {ownVersion
            ? t("toolActionReview.edit.detailsAreOriginal")
            : t("toolActionReview.theExactValuesSavedFor")}
        </p>
      )}
      {changes.length > 0 ? (
        <div className="mt-4 flex min-w-0 flex-col gap-4">
          {review.status === "pending" && review.changedSinceRequested ? (
            <ChangedSinceNotice />
          ) : null}
          <ReviewChanges changes={changes} />
          {otherFields.length > 0 ? (
            <p className="m-0 text-og-sm text-og-fg-muted" data-og-review-other-fields="">
              {t("toolActionReview.alsoSets", { fields: otherFields.join(", ") })}
            </p>
          ) : null}
          <div>
            <button
              type="button"
              aria-expanded={showSent}
              onClick={() => setSentToggled(!showSent)}
              className={linkButton}
              data-og-review-sent-toggle=""
            >
              {showSent
                ? t("toolActionReview.hideSentValues")
                : t("toolActionReview.showSentValues")}
              <ChevronRightIcon
                className={cn("size-3.5 shrink-0 transition-transform", showSent && "rotate-90")}
                aria-hidden="true"
              />
            </button>
          </div>
        </div>
      ) : null}
      {!showSent ? null : trail.length > 0 ? (
        <button
          type="button"
          className="mt-3 inline-flex min-h-11 items-center gap-1.5 text-og-sm text-og-fg-muted underline underline-offset-4 hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
          onClick={up}
        >
          <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
          {t("toolActionReview.backTo")} {trail.at(-1)?.label ?? t("toolActionReview.allValues")}
        </button>
      ) : null}
      {!showSent ? null : error ? (
        <div role="alert" className="mt-4 py-4 text-og-sm">
          {t("toolActionReview.couldnTLoadTheseDetails")}{" "}
          <button
            type="button"
            onClick={() => setRetry((value) => value + 1)}
            className="min-h-11 underline underline-offset-4 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
          >
            {t("toolActionReview.tryAgain")}
          </button>
        </div>
      ) : !page ? (
        <p role="status" className="mt-4 py-4 text-og-sm text-og-fg-muted">
          {t("toolActionReview.loadingDetails")}
        </p>
      ) : (
        <>
          <dl className="m-0 mt-4 divide-y divide-og-border border-y border-og-border">
            {page.items.map((item) => (
              <div key={`${page.path}:${item.label}`} className="py-3">
                <dt className="m-0 text-og-xs text-og-fg-muted">{item.label}</dt>
                <dd className="m-0 mt-1 whitespace-pre-wrap break-words text-og-sm leading-relaxed [overflow-wrap:anywhere]">
                  {item.truncated && item.path ? (
                    <button
                      type="button"
                      aria-label={t("toolActionReview.openLabel", { label: item.label })}
                      className={cn(linkButton, "max-w-full")}
                      onClick={() => open(item.path!, item.label)}
                    >
                      <span className="min-w-0 break-words focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40">
                        <SecretRefText text={item.value} linkable={false} />
                      </span>
                      <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    </button>
                  ) : (
                    <SecretRefText text={item.value} />
                  )}
                  {item.detail ? (
                    <span className="mt-0.5 block text-og-xs text-og-fg-muted">
                      <SecretRefText text={local(item.detail)} linkable={false} />
                    </span>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
          {page.total > page.items.length || offset > 0 ? (
            <nav
              aria-label={t("toolActionReview.detailPages")}
              className="mt-4 flex flex-wrap items-center justify-between gap-3 text-og-sm"
            >
              <button
                type="button"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - 25))}
                className="min-h-11 rounded-og-md border border-og-border px-3 hover:bg-og-hover disabled:opacity-40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
              >
                {t("toolActionReview.previous")}
              </button>
              <span className="text-og-fg-muted tabular-nums">
                {page.total === 0
                  ? t("toolActionReview.noItems")
                  : t("toolActionReview.itemsOfTotal", {
                      from: (offset + 1).toLocaleString(t.locale),
                      to: (offset + page.items.length).toLocaleString(t.locale),
                      total: page.total.toLocaleString(t.locale),
                    })}
              </span>
              <button
                type="button"
                disabled={page.nextOffset === null}
                onClick={() => setOffset(page.nextOffset ?? offset)}
                className="min-h-11 rounded-og-md border border-og-border px-3 hover:bg-og-hover disabled:opacity-40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
              >
                {t("toolActionReview.next")}
              </button>
            </nav>
          ) : null}
        </>
      )}
    </section>
  );
}
