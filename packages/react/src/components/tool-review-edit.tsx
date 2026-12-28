import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type TextareaHTMLAttributes,
} from "react";
import { CircleAlertIcon, PencilIcon } from "lucide-react";
import type { ToolActionReview } from "@opengeni/sdk";
import { cn } from "../lib/cn";
import { useOpenGeniText } from "../messages/runtime";
import {
  toolReviewEmailHeader,
  toolReviewEmailLabel,
  toolReviewPartsText,
  toolReviewProblemField,
  toolReviewProblemText,
  type ToolReviewEdit,
  type ToolReviewEmailField,
} from "../tool-review-edit-model";
import { SecretRefText } from "./secret-ref-chip";

// 16px text on touch screens, or iOS zooms the page into the field.
const inputClass =
  "box-border w-full min-w-0 rounded-og-md border border-og-border bg-og-surface-1 px-3 py-2 font-og-sans text-og-sm leading-relaxed text-og-fg outline-hidden pointer-coarse:text-[16px] placeholder:text-og-fg-subtle focus:border-og-accent disabled:opacity-60 aria-[invalid=true]:border-og-status-failed";
const quietButton =
  "inline-flex min-h-8 items-center rounded-og-sm text-og-xs font-medium text-og-fg-muted underline decoration-og-border-strong underline-offset-4 hover:text-og-fg hover:decoration-current disabled:opacity-55 [@media(pointer:coarse)]:min-h-11 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40";

/** Text that is exactly what goes out: only the agent's own references read as chips. */
export function EditedText({ parts }: { parts: ToolReviewEdit["draft"]["body"] }) {
  return (
    <>
      {parts.map((part, index) =>
        "text" in part ? (
          // oxlint-disable-next-line react/no-array-index-key -- the parts of one text, in order
          <span key={index}>{part.text}</span>
        ) : (
          // oxlint-disable-next-line react/no-array-index-key -- as above
          <SecretRefText key={index} text={part.reference} />
        ),
      )}
    </>
  );
}

/**
 * A text field as tall as its text, so the card's own scrolling is the only
 * one. The same text laid out behind it gives the height.
 */
function GrowingText({
  value,
  className,
  ...rest
}: Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value"> & {
  value: string;
}) {
  return (
    <div className="grid min-w-0">
      <div
        aria-hidden="true"
        className={cn(
          inputClass,
          "invisible [grid-area:1/1] whitespace-pre-wrap [overflow-wrap:anywhere]",
          className,
        )}
      >
        {`${value}\n`}
      </div>
      <textarea
        {...rest}
        value={value}
        className={cn(
          inputClass,
          "m-0 resize-none overflow-hidden [grid-area:1/1] [overflow-wrap:anywhere]",
          className,
        )}
      />
    </div>
  );
}

/**
 * Opening the form of a long email from its buttons would leave the person at
 * its end: bring its beginning into view, with the card's title above it.
 */
function showFormStart(form: HTMLElement): void {
  let scroller = form.parentElement;
  while (
    scroller &&
    !(
      scroller.scrollHeight > scroller.clientHeight + 1 &&
      /^(auto|scroll)$/u.test(getComputedStyle(scroller).overflowY)
    )
  )
    scroller = scroller.parentElement;
  if (!scroller) return;
  const above = scroller.getBoundingClientRect().top - form.getBoundingClientRect().top;
  if (above > 0) scroller.scrollTop -= above + 80;
}

/**
 * The email's own fields, in the order a mail program has them; or those of a
 * decision card's draft, which goes to whoever the agent named in its own words.
 */
export function EmailEditor({
  review,
  edit,
  disabled,
}: {
  review: ToolActionReview;
  edit: ToolReviewEdit;
  disabled: boolean;
}) {
  const t = useOpenGeniText();
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const problem = useRef<HTMLParagraphElement>(null);
  const [copies, setCopies] = useState(
    () => edit.draft.cc.trim() !== "" || edit.draft.bcc.trim() !== "",
  );
  const showCopies = copies || edit.draft.cc.trim() !== "" || edit.draft.bcc.trim() !== "";
  const problemField = edit.problem ? toolReviewProblemField(edit.problem) : null;
  const field = (name: ToolReviewEmailField) =>
    root.current?.querySelector<HTMLTextAreaElement | HTMLInputElement>(
      `[data-og-review-edit="${name}"]`,
    );
  useEffect(() => {
    if (root.current) showFormStart(root.current);
    // With a mouse and keyboard the text is ready to type in. On a touch
    // screen the keyboard would cover the email before it is read.
    if (typeof matchMedia === "undefined" || !matchMedia("(pointer: fine)").matches) return;
    const body = field("body");
    body?.focus({ preventScroll: true });
    body?.setSelectionRange(body.value.length, body.value.length);
  }, []);
  useEffect(() => {
    if (!problemField) return;
    field(problemField)?.focus();
    // The field alone may show, with the reason under the card's edge.
    problem.current?.scrollIntoView?.({ block: "nearest" });
  }, [edit.problem, problemField]);
  const row = (name: ToolReviewEmailField): ReactNode => {
    const invalid = problemField === name;
    const props = {
      id: `${id}-${name}`,
      value:
        name === "subject" || name === "body"
          ? toolReviewPartsText(edit.draft[name])
          : edit.draft[name],
      disabled,
      "aria-invalid": invalid || undefined,
      "aria-describedby": invalid ? `${id}-problem` : undefined,
      "data-og-review-edit": name,
    };
    return (
      <div className="min-w-0" key={name}>
        <label htmlFor={props.id} className="mb-1 block text-og-xs text-og-fg-muted">
          {toolReviewEmailLabel(t, review, name)}
        </label>
        {name === "body" ? (
          <GrowingText
            {...props}
            className="min-h-32"
            onChange={(event) => edit.set(name, event.target.value)}
          />
        ) : name === "subject" || edit.plain ? (
          <input
            {...props}
            type="text"
            className={inputClass}
            onChange={(event) => edit.set(name, event.target.value)}
          />
        ) : (
          <GrowingText
            {...props}
            rows={1}
            inputMode="email"
            autoCapitalize="none"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            onChange={(event) => edit.set(name, event.target.value.replace(/[\r\n]+/gu, ", "))}
            onKeyDown={(event) => {
              // A new line means nothing in a list of people.
              if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
            }}
          />
        )}
        {invalid && edit.problem ? (
          <p
            ref={problem}
            id={`${id}-problem`}
            role="alert"
            className="m-0 mt-1 text-og-xs leading-relaxed text-og-status-failed"
          >
            {toolReviewProblemText(t, edit.problem)}
          </p>
        ) : null}
      </div>
    );
  };
  return (
    <div ref={root} className="mb-3 flex min-w-0 flex-col gap-3 last:mb-0" data-og-review-editor="">
      {toolReviewEmailHeader(review).map((entry) => (
        <div key={entry.path} className="min-w-0">
          <p className="m-0 text-og-xs text-og-fg-muted">{entry.label}</p>
          <p className="m-0 mt-0.5 text-og-sm leading-relaxed text-og-fg [overflow-wrap:anywhere]">
            {entry.preview}
          </p>
        </div>
      ))}
      {edit.fields.includes("to") ? row("to") : null}
      {!edit.fields.includes("cc") ? null : showCopies ? (
        <>
          {row("cc")}
          {row("bcc")}
        </>
      ) : (
        <button
          type="button"
          disabled={disabled}
          className={cn(quietButton, "-mt-2 self-start")}
          onClick={() => {
            setCopies(true);
            requestAnimationFrame(() => field("cc")?.focus());
          }}
        >
          {t("toolActionReview.edit.addCcBcc")}
        </button>
      )}
      {edit.fields.includes("subject") ? row("subject") : null}
      {row("body")}
    </div>
  );
}

/** What the person's version means for what goes out, and the way back. */
export function EditNotes({
  edit,
  disabled,
  choices = false,
}: {
  edit: ToolReviewEdit;
  disabled: boolean;
  /** The draft of a card that is answered by a choice, which may not be to send it. */
  choices?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  const warning = "m-0 flex min-w-0 items-start gap-1.5 leading-relaxed text-og-fg";
  const warningIcon = (
    <CircleAlertIcon
      aria-hidden="true"
      className="mt-[0.2em] size-3.5 shrink-0 text-og-status-waiting"
    />
  );
  if (edit.earlier)
    return (
      <div
        role="status"
        className="mb-3 rounded-og-md bg-og-fg/[0.035] px-3 py-2 text-og-sm text-og-fg"
        data-og-review-earlier=""
      >
        <p className="m-0 leading-relaxed">
          {t(edit.plain ? "decisionCards.draftEarlier" : "toolActionReview.edit.earlier")}
        </p>
        <div className="flex flex-wrap gap-x-4 [@media(pointer:coarse)]:-mb-2">
          <button
            type="button"
            className={cn(quietButton, "text-og-fg")}
            disabled={disabled}
            onClick={edit.earlier.use}
          >
            {t("toolActionReview.edit.useMine")}
          </button>
          <button
            type="button"
            className={quietButton}
            disabled={disabled}
            onClick={edit.earlier.dismiss}
          >
            {t("toolActionReview.edit.dismiss")}
          </button>
        </div>
      </div>
    );
  if (edit.changed.length === 0) return null;
  return (
    <div
      className="mb-3 flex min-w-0 flex-col gap-1.5 text-og-xs text-og-fg-muted"
      data-og-review-edited=""
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3">
        <span className="flex min-w-0 items-start gap-1.5 leading-relaxed">
          <PencilIcon aria-hidden="true" className="mt-[0.2em] size-3.5 shrink-0" />
          {t(
            !edit.plain
              ? "toolActionReview.edit.changed"
              : choices
                ? "decisionCards.draftChangedChoices"
                : "decisionCards.draftChanged",
          )}
        </span>
        <button type="button" className={quietButton} disabled={disabled} onClick={edit.undo}>
          {t("toolActionReview.edit.undo")}
        </button>
      </div>
      {edit.losesFormatting ? (
        <p className={warning}>
          {warningIcon}
          {t("toolActionReview.edit.losesFormatting")}
        </p>
      ) : null}
      {edit.plainReference ? (
        <p className={warning}>
          {warningIcon}
          {t("toolActionReview.edit.plainReference")}
        </p>
      ) : null}
    </div>
  );
}

/** While editing, the raw references in the text and what becomes of them. */
export function EditReferences({ edit }: { edit: ToolReviewEdit }) {
  const t = useOpenGeniText();
  if (!edit.editing || edit.references.length === 0) return null;
  return (
    <p className="m-0 mb-3 flex flex-wrap items-center gap-1.5 text-og-xs leading-relaxed text-og-fg-muted">
      {t("toolActionReview.edit.keepsReference")}
      {[...new Set(edit.references)].map((reference) => (
        <SecretRefText key={reference} text={reference} linkable={false} />
      ))}
    </p>
  );
}
