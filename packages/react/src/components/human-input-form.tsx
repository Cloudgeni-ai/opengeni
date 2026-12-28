import type {
  HumanInputAnswer,
  HumanInputQuestion,
  HumanInputSecretAnswer,
  HumanInputSecretSaveTo,
  HumanInputSecretSpec,
  SkillRecord,
  SessionHumanInputRequest,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import { ChevronDownIcon, ChevronUpIcon, MessageCircleQuestionIcon } from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { cn } from "../lib/cn";
import {
  readSkillBase,
  SkillRevisionFiles,
  SkillUpdateChanges,
} from "../ui/skill-revision-changes";
import { ChoiceIndicator, choiceRowClass } from "./choice-row";
import { useErrorMessage } from "../lib/error-message";
import {
  answersFromDrafts,
  choiceOffersOther,
  defaultHumanInputFormMessages,
  humanInputAgentMayDecide,
  humanInputNothingToSend,
  humanInputSaysNone,
  mergeHumanInputFormMessages,
  emptyDraft,
  initialDrafts,
  secretAnswerFromReading,
  secretAnswerRefusalText,
  secretWebsiteHost,
  type HumanInputAnswerDraft,
  type HumanInputFormMessages,
} from "../human-input-model";
import {
  forgetHumanInputDraft,
  readHumanInputDraft,
  writeHumanInputDraft,
  type HumanInputDraftScope,
} from "../human-input-draft-store";
import { SecretQuestionField, type SecretFieldHandle } from "./secret-question-field";
import {
  ClampedText,
  DecisionActions,
  DecisionButton,
  DecisionMark,
  decisionCardClass,
  decisionCardPad,
  useDecisionFrame,
  type DecisionButtonProps,
} from "./decision-card";
import { useDecisionPress } from "./decision-press";
import { InlineMarkdown } from "./markdown";
import { useOpenGeniText } from "../messages/runtime";

export {
  answersFromDrafts,
  defaultHumanInputFormMessages,
  type HumanInputAnswerDraft,
  type HumanInputFormMessages,
};

/**
 * A button that answers the request: only a press that began on it counts. A
 * submit button leaves out `onDecide`; its form then sends.
 */
function AnswerButton({
  decides,
  onDecide,
  focusOnMount = false,
  ...button
}: Omit<DecisionButtonProps, "onClick"> & {
  decides: unknown;
  onDecide?: (() => void) | undefined;
  focusOnMount?: boolean | undefined;
}) {
  const press = useDecisionPress(decides, onDecide);
  const { ref } = press;
  const wantsFocus = useRef(focusOnMount);
  useLayoutEffect(() => {
    if (wantsFocus.current) ref.current?.focus({ preventScroll: true });
    wantsFocus.current = false;
  }, [ref]);
  return <DecisionButton {...button} {...press} />;
}

class SkillReviewVerificationError extends Error {}

export type HumanInputFormProps = {
  /**
   * Scoped immutable revision reader. Saving a Skill fails closed without its
   * full preview. For an update it is also called with `revisionId` set to
   * the reference's `expectedRevisionId` (the live revision it was proposed
   * against) to show what changes; when that read fails or returns another
   * revision, the preview says it can't compare and shows the proposed files.
   */
  loadSkillReview?:
    | ((reference: NonNullable<HumanInputQuestion["skillReview"]>) => Promise<SkillRecord>)
    | undefined;
  /**
   * With `workspaceId` and `sessionId` (as on a full pending request), unsent
   * non-secret answers are kept per browser tab and restored when the card
   * mounts again, e.g. after visiting Settings and coming back.
   */
  request: Pick<SessionHumanInputRequest, "id" | "questions" | "allowSkip" | "expiresAt"> &
    Partial<
      Pick<
        SessionHumanInputRequest,
        "workspaceId" | "sessionId" | "status" | "origin" | "secretSaveTargets" | "newSecretsVault"
      >
    >;
  /**
   * Resolve only once the response was accepted: the form then forgets the
   * unsent draft and clears secret fields. Reject when sending failed so the
   * card keeps what was typed for a retry.
   */
  onSubmit: (response: SubmitHumanInputResponseRequest) => void | Promise<void>;
  submitting?: boolean | undefined;
  error?: string | null | undefined;
  title?: ReactNode;
  description?: ReactNode;
  /** e.g. "1 of 2" when a host is stepping through parallel requests. */
  progressLabel?: ReactNode;
  submitLabel?: string | undefined;
  skipLabel?: string | undefined;
  /**
   * "Let the agent decide", offered on every ordinary question (never on a
   * secret, a Skill review or a secret approval) in place of Skip. By default
   * it settles the request with `{ outcome: "skipped", agentDecides: true }`,
   * so the asking agent makes its own best choice. A host can hand the
   * question to another agent instead (a sub-session's parent); resolve once
   * that was sent. `false` hides the action.
   */
  onLetAgentDecide?: (() => void | Promise<void>) | false | undefined;
  /** An agent was asked to decide: the action is replaced by a note; answering still works. */
  agentDeciding?: boolean | undefined;
  messages?: Partial<HumanInputFormMessages> | undefined;
  autoFocus?: boolean | undefined;
  /** Start collapsed to a compact bar (drafts still retained). */
  defaultCollapsed?: boolean | undefined;
  /**
   * Answer a yes/no decision (one required choice between an accept and a
   * decline option, without Other) with two buttons instead of a radio list.
   * Off by default; embedded conversations turn it on.
   */
  decisionButtons?: boolean | undefined;
  /**
   * The host's Save to choices for secret answers. The server's request
   * projection caps these choices when available.
   */
  allowedSaveTo?: readonly HumanInputSecretSaveTo[] | undefined;
  className?: string | undefined;
};

/**
 * Styled but host-neutral renderer for one structured request. Matches the
 * waiting-tone decision language of ApprovalSurface: question-first, compact
 * options, sticky ask/submit chrome. Hosts can replace title/description or
 * use `useHumanInputRequests` headlessly.
 */
export function HumanInputForm(props: HumanInputFormProps) {
  // The pending-request read model is refreshed after session events and
  // returns newly allocated question arrays for the same durable request.
  // Key the state owner by that request's lifecycle identity so reconciliation
  // cannot erase an answer that the operator is still typing.
  return <HumanInputRequestForm key={props.request.id} {...props} />;
}

function HumanInputRequestForm({
  request,
  onSubmit,
  loadSkillReview,
  submitting = false,
  error,
  title,
  description,
  progressLabel,
  submitLabel,
  skipLabel,
  onLetAgentDecide,
  agentDeciding = false,
  messages: messageOverrides,
  autoFocus = true,
  defaultCollapsed = false,
  decisionButtons = false,
  allowedSaveTo,
  className,
}: HumanInputFormProps) {
  const t = useOpenGeniText();
  const frame = useDecisionFrame();
  const pad = frame?.pad ?? decisionCardPad;
  const formatError = useErrorMessage();
  const messages = mergeHumanInputFormMessages(defaultHumanInputFormMessages(t), messageOverrides);
  const serverSaveTargets = request.secretSaveTargets;
  const hostSaveTargets = allowedSaveTo?.filter((target) => serverSaveTargets?.includes(target));
  const secretSaveTargets = serverSaveTargets
    ? hostSaveTargets?.length
      ? hostSaveTargets
      : serverSaveTargets
    : allowedSaveTo;
  const singleQuestion = request.questions.length === 1 ? request.questions[0]! : null;
  // Several questions are asked one at a time; every step stays mounted (hidden)
  // so typed secrets and drafts survive moving back and forth.
  const multi = request.questions.length > 1;
  const lastStep = request.questions.length - 1;
  const [step, setStep] = useState(0);
  const stepIndex = Math.min(step, Math.max(0, lastStep));
  const stepQuestion = request.questions[stepIndex] ?? null;
  const headerQuestion = singleQuestion ?? (multi ? stepQuestion : null);
  const decision = binaryDecision(request.questions, { inferFromLabels: decisionButtons });
  const [decisionChoice, setDecisionChoice] = useState<string | null>(null);
  // Agent-written question text renders as inline Markdown; host-provided
  // titles and messages render as given.
  const questionTitle =
    title === undefined && headerQuestion ? (headerQuestion.label ?? headerQuestion.prompt) : null;
  /** The heading asks the current question; the body holds only its answer. */
  const headerCarriesQuestion = questionTitle !== null;
  // The prompt under a label, then the agent's help text, as one clamped
  // paragraph: a long ask keeps the card short, "more" shows the rest.
  const descriptionParts =
    description === undefined && headerQuestion && headerCarriesQuestion
      ? (
          [
            ["prompt", headerQuestion.label ? headerQuestion.prompt : null],
            ["help", headerQuestion.helpText ?? null],
          ] as const
        ).filter((part): part is readonly ["prompt" | "help", string] => Boolean(part[1]?.trim()))
      : [];
  // A link the person must open (a sign-in page) stays in view more often.
  const descriptionLines = descriptionParts.some(([, text]) => /https?:\/\/|\]\(/u.test(text))
    ? 4
    : 2;
  // The header paragraph already carries the help text; the body doesn't repeat it.
  const headerShowsHelp = descriptionParts.some(([part]) => part === "help");
  const questionDescription = descriptionParts.map(([part, text], index) => (
    <Fragment key={part}>
      {index > 0 ? " " : null}
      <span data-human-input-description-part={part} className="[overflow-wrap:anywhere]">
        <InlineMarkdown>{text}</InlineMarkdown>
      </span>
    </Fragment>
  ));
  const resolvedTitle =
    questionTitle !== null ? (
      <InlineMarkdown>{questionTitle}</InlineMarkdown>
    ) : title === undefined ? (
      messages.title
    ) : (
      title
    );
  const resolvedDescription =
    questionDescription.length > 0 ? (
      <ClampedText
        inline
        lines={descriptionLines}
        className="[overflow-wrap:anywhere]"
        showAll={t("humanInputForm.more")}
        showLess={t("humanInputForm.less")}
      >
        {questionDescription}
      </ClampedText>
    ) : description === undefined ? (
      headerCarriesQuestion ? null : (
        messages.description || null
      )
    ) : (
      description
    );
  // The site a secret is for, beside the step: the field then needs no row of its own.
  const headerSecretSite =
    headerCarriesQuestion && headerQuestion?.kind === "secret" && headerQuestion.secret
      ? secretWebsiteHost(headerQuestion.secret)
      : null;
  const resolvedSubmitLabel =
    submitLabel ?? (multi ? messages.submit : (messages.submitOne ?? messages.submit));
  const resolvedSkipLabel = skipLabel ?? messages.skip;
  const formId = useId();
  const titleId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const draftScope = useMemo<HumanInputDraftScope | null>(
    () =>
      request.workspaceId && request.sessionId
        ? { workspaceId: request.workspaceId, sessionId: request.sessionId, requestId: request.id }
        : null,
    [request.id, request.sessionId, request.workspaceId],
  );
  const requestSettled = request.status !== undefined && request.status !== "pending";
  const [drafts, setDrafts] = useState<Record<string, HumanInputAnswerDraft>>(() => ({
    ...initialDrafts(request.questions),
    ...(draftScope && !requestSettled ? readHumanInputDraft(draftScope, request) : null),
  }));
  // Once a response is accepted, nothing typed afterwards becomes a draft again.
  const draftClosed = useRef(false);
  // Mounting (or StrictMode's second mount) is not an edit: rewriting the
  // restored draft would refresh its age and let it outlive a pending-list
  // read that already settled it.
  const mountedDrafts = useRef(drafts);
  const questionsRef = useRef(request.questions);
  questionsRef.current = request.questions;
  useEffect(() => {
    if (!draftScope) return;
    if (requestSettled) {
      draftClosed.current = true;
      forgetHumanInputDraft(draftScope);
      return;
    }
    if (draftClosed.current || drafts === mountedDrafts.current) return;
    writeHumanInputDraft(draftScope, questionsRef.current, drafts);
  }, [draftScope, drafts, requestSettled]);
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [submittingInternally, setSubmittingInternally] = useState(false);
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const submissionInFlight = useRef(false);
  const submissionGeneration = useRef(0);
  // Secret answers stay in their uncontrolled inputs until submit.
  const secretHandles = useRef(new Map<string, SecretFieldHandle>());
  const secretRegistrars = useMemo(
    () => new Map<string, (handle: SecretFieldHandle | null) => void>(),
    [],
  );
  const registerSecret = useCallback(
    (questionId: string) => {
      let registrar = secretRegistrars.get(questionId);
      if (!registrar) {
        registrar = (handle) => {
          if (handle) secretHandles.current.set(questionId, handle);
          else secretHandles.current.delete(questionId);
        };
        secretRegistrars.set(questionId, registrar);
      }
      return registrar;
    },
    [secretRegistrars],
  );
  // In a frame the card is on its way as soon as it is answered, and says so.
  const busy = !frame && (submitting || submittingInternally);
  const reviewIdentity = JSON.stringify(
    request.questions
      .filter((question) => question.skillReview)
      .map((question) => ({
        id: question.id,
        reference: {
          sourceOperationId: question.skillReview!.sourceOperationId,
          skillId: question.skillReview!.skillId,
          revisionId: question.skillReview!.revisionId,
          expectedRevisionId: question.skillReview!.expectedRevisionId,
          expectedScopeVersion: question.skillReview!.expectedScopeVersion,
          ...(question.skillReview!.removalOperationId
            ? { removalOperationId: question.skillReview!.removalOperationId }
            : {}),
        },
      })),
  );
  const [reviewReload, setReviewReload] = useState(0);
  const [reviews, setReviews] = useState<{
    loader: typeof loadSkillReview;
    identity: string;
    records: Record<string, SkillRecord>;
    /** The revision each update was proposed against; null when it couldn't be read. */
    bases: Record<string, SkillRecord | "failed">;
    error: string | null;
  } | null>(null);
  useEffect(() => {
    let current = true;
    const questions = JSON.parse(reviewIdentity) as Array<{
      id: string;
      reference: NonNullable<HumanInputQuestion["skillReview"]>;
    }>;
    if (!questions.length) return;
    setReviews(null);
    void Promise.all(
      questions.map(async (question) => {
        if (!loadSkillReview) throw new Error(t("humanInputForm.thisClientCannotPreviewSkill"));
        const reference = question.reference;
        const record = await loadSkillReview(reference);
        if (
          record.id !== reference.skillId ||
          record.revisionId !== reference.revisionId ||
          (record.removalOperationId ?? undefined) !== reference.removalOperationId ||
          !record.files.some((file) => file.path === "SKILL.md")
        ) {
          throw new SkillReviewVerificationError(
            t("humanInputForm.theRequestedSkillRevisionCould"),
          );
        }
        // An update shows what it changes against the revision it was
        // proposed against; a new Skill, its files as they would be saved.
        const base =
          reference.removalOperationId || !reference.expectedRevisionId
            ? undefined
            : await readSkillBase(
                (revisionId) => loadSkillReview({ ...reference, revisionId }),
                reference.skillId,
                reference.expectedRevisionId,
              );
        return [question.id, record, base] as const;
      }),
    )
      .then((records) => {
        if (current)
          setReviews({
            loader: loadSkillReview,
            identity: reviewIdentity,
            records: Object.fromEntries(records.map(([id, record]) => [id, record])),
            bases: Object.fromEntries(
              records.flatMap(([id, , base]) => (base === undefined ? [] : [[id, base]])),
            ),
            error: null,
          });
      })
      .catch((cause) => {
        if (current)
          setReviews({
            loader: loadSkillReview,
            identity: reviewIdentity,
            records: {},
            bases: {},
            error: formatError(
              cause,
              cause instanceof SkillReviewVerificationError
                ? cause.message
                : !loadSkillReview
                  ? t("humanInputForm.thisClientCannotPreviewSkill")
                  : undefined,
            ),
          });
      });
    return () => {
      current = false;
    };
  }, [loadSkillReview, reviewIdentity, reviewReload, formatError, t]);
  const visibleReviews =
    reviews?.loader === loadSkillReview && reviews?.identity === reviewIdentity ? reviews : null;
  const preview = (question: HumanInputQuestion) => {
    if (!question.skillReview) return null;
    const record = visibleReviews?.records[question.id];
    const base = visibleReviews?.bases[question.id];
    const removal = Boolean(question.skillReview.removalOperationId);
    return (
      <div className="mb-3 min-w-0 space-y-2" data-skill-review="">
        {record ? (
          <>
            <p className="text-og-sm">
              {record.title ?? t("humanInputForm.skill")}{" "}
              {t("humanInputForm.scopeFiles", {
                scope: record.scope,
                count: record.files.length,
              })}
            </p>
            <p className="text-og-xs text-og-fg-muted">
              {record.scope === "organization" && !removal
                ? `${t("humanInputForm.savingChangesTheOrganization")} `
                : null}
              {removal
                ? t("humanInputForm.permanentlyDeletesThisSkillAnd")
                : base && base !== "failed"
                  ? t("humanInputForm.savingAppliesTheseChanges")
                  : t("humanInputForm.savingActivatesTheseExactFiles")}
            </p>
            {/* In-chat cards stay compact: what changes scrolls in place. In a frame the card does. */}
            <div
              className={cn("min-w-0", !frame && "max-h-[min(28rem,60vh)] overflow-y-auto")}
              data-skill-review-body=""
            >
              {base ? (
                <SkillUpdateChanges
                  proposal={record}
                  base={base}
                  onRetry={() => setReviewReload((value) => value + 1)}
                />
              ) : (
                <SkillRevisionFiles files={record.files} />
              )}
            </div>
          </>
        ) : visibleReviews?.error ? (
          <>
            <p role="alert" className="text-og-sm">
              {visibleReviews.error}
            </p>
            <button type="button" onClick={() => setReviewReload((value) => value + 1)}>
              {t("humanInputForm.retryPreview")}
            </button>
          </>
        ) : (
          <p role="status" className="text-og-sm">
            {t("humanInputForm.loadingTheExactSkillFiles")}
          </p>
        )}
      </div>
    );
  };

  const update = (
    questionId: string,
    apply: (draft: HumanInputAnswerDraft) => HumanInputAnswerDraft,
  ): void => {
    setDrafts((current) => ({
      ...current,
      [questionId]: apply(current[questionId] ?? emptyDraft()),
    }));
    setValidationErrors((current) => {
      if (!(questionId in current)) return current;
      const next = { ...current };
      delete next[questionId];
      return next;
    });
  };

  const clearValidationError = (questionId: string): void =>
    setValidationErrors((current) => {
      if (!(questionId in current)) return current;
      const next = { ...current };
      delete next[questionId];
      return next;
    });

  /** Resolves true when the host accepted the response. */
  const submitResponse = async (response: SubmitHumanInputResponseRequest): Promise<boolean> => {
    if (busy || submissionInFlight.current) return false;
    const generation = submissionGeneration.current;
    submissionInFlight.current = true;
    setSubmissionError(null);
    setSubmittingInternally(true);
    try {
      await onSubmit(response);
      if (draftScope) {
        draftClosed.current = true;
        forgetHumanInputDraft(draftScope);
      }
      return true;
    } catch (cause) {
      if (generation === submissionGeneration.current) {
        setSubmissionError(secretAnswerRefusalText(cause) ?? formatError(cause));
      }
      return false;
    } finally {
      if (generation === submissionGeneration.current) {
        submissionInFlight.current = false;
        setSubmittingInternally(false);
      }
    }
  };

  const focusQuestion = (questionId: string, scroll = true): void => {
    const root = bodyRef.current;
    if (!root) return;
    const block = Array.from(
      root.querySelectorAll<HTMLElement>("[data-human-input-question]"),
    ).find((node) => node.getAttribute("data-human-input-question") === questionId);
    if (scroll) block?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    const focusable = block?.querySelector<HTMLElement>(
      "input:not([type='hidden']):not([disabled]), textarea:not([disabled])",
    );
    focusable?.focus({ preventScroll: true });
  };

  /** The validation error for one question's current answer, if any. */
  const questionError = (question: HumanInputQuestion): string | null => {
    if (question.kind === "secret") {
      const handle = secretHandles.current.get(question.id);
      if (!handle) return null;
      const secret = secretAnswerFromReading(t, question, handle.read(), messages);
      return secret && "error" in secret ? secret.error : null;
    }
    return answersFromDrafts(t, [question], drafts, messages).errors[question.id] ?? null;
  };

  const goToStep = (next: number): void => {
    const target = request.questions[next];
    if (!target) return;
    setStep(next);
    // After paint, once the step is visible. A frame shows it from its top, title included.
    requestAnimationFrame(() => focusQuestion(target.id, !frame));
  };

  const nextStep = (): void => {
    if (!stepQuestion) return;
    const stepProblem = questionError(stepQuestion);
    if (stepProblem) {
      setValidationErrors((current) => ({ ...current, [stepQuestion.id]: stepProblem }));
      requestAnimationFrame(() => focusQuestion(stepQuestion.id));
      return;
    }
    goToStep(step + 1);
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    // Enter (or the primary button) on an earlier step moves on instead of sending.
    if (multi && step < lastStep) {
      nextStep();
      return;
    }
    const result = answersFromDrafts(t, request.questions, drafts, messages);
    const secretAnswers: HumanInputSecretAnswer[] = [];
    const secretPublicAnswers = new Map<string, HumanInputAnswer>();
    for (const question of request.questions) {
      if (question.kind !== "secret") continue;
      const handle = secretHandles.current.get(question.id);
      if (!handle) continue;
      const secret = secretAnswerFromReading(t, question, handle.read(), messages);
      if (!secret) continue;
      if ("error" in secret) {
        result.errors[question.id] = secret.error;
        continue;
      }
      secretAnswers.push(secret.secretAnswer);
      secretPublicAnswers.set(question.id, secret.answer);
    }
    if (Object.keys(result.errors).length > 0) {
      setValidationErrors(result.errors);
      const firstInvalid = request.questions.find((question) => question.id in result.errors);
      if (firstInvalid) {
        setStep(request.questions.indexOf(firstInvalid));
        // After paint so aria-invalid / error text exist under the question.
        requestAnimationFrame(() => focusQuestion(firstInvalid.id));
      }
      return;
    }
    const unreviewedSave = request.questions.find(
      (question) =>
        question.skillReview &&
        !visibleReviews?.records[question.id] &&
        result.answers.some(
          (answer) => answer.questionId === question.id && answer.values.includes("save"),
        ),
    );
    if (unreviewedSave) {
      setStep(request.questions.indexOf(unreviewedSave));
      setValidationErrors({
        [unreviewedSave.id]: unreviewedSave.skillReview?.removalOperationId
          ? t("humanInputForm.loadTheExactSkillProposal")
          : t("humanInputForm.loadTheExactSkillFiles"),
      });
      return;
    }
    // Keep the request's question order across drafted and secret answers.
    const drafted = new Map(result.answers.map((answer) => [answer.questionId, answer]));
    const answers = request.questions.flatMap((question) => {
      const answer = drafted.get(question.id) ?? secretPublicAnswers.get(question.id);
      return answer ? [answer] : [];
    });
    const accepted = await submitResponse({
      outcome: "answered",
      answers,
      ...(secretAnswers.length > 0 ? { secretAnswers } : {}),
    });
    if (accepted) for (const handle of secretHandles.current.values()) handle.clear();
  };

  const stepLabel = multi
    ? t("humanInputForm.questionOfTotal", { current: step + 1, total: request.questions.length })
    : null;
  const metaBits = [
    headerSecretSite && headerQuestion?.secret ? (
      <span
        key="site"
        id={`${formId}-${singleQuestion ? 0 : stepIndex}-site`}
        data-secret-site=""
        className="[overflow-wrap:anywhere]"
      >
        {messages.secretForSite(
          headerSecretSite,
          (headerQuestion.secret.itemType ?? "login") === "login",
        )}
      </span>
    ) : null,
    progressLabel,
    stepLabel,
    request.expiresAt ? (
      <>
        {messages.deadlineLabel}{" "}
        <time
          dateTime={request.expiresAt}
          title={new Date(request.expiresAt).toLocaleString(t.locale)}
        >
          {messages.formatDeadline(request.expiresAt)}
        </time>
      </>
    ) : null,
  ].filter(Boolean);
  const meta =
    metaBits.length > 0
      ? metaBits.map((bit, index) => (
          // Positional facts of one line; a deadline is markup, not text.
          // oxlint-disable-next-line react/no-array-index-key -- fixed positions
          <Fragment key={index}>
            {index > 0 ? " · " : null}
            {bit}
          </Fragment>
        ))
      : null;
  const errorText = error ?? submissionError;
  const agentMayDecide = onLetAgentDecide !== false && humanInputAgentMayDecide(request);
  const [delegating, setDelegating] = useState(false);
  const letAgentDecide = async (): Promise<void> => {
    if (busy || delegating) return;
    if (typeof onLetAgentDecide !== "function") {
      await submitResponse({ outcome: "skipped", agentDecides: true });
      return;
    }
    setSubmissionError(null);
    setDelegating(true);
    try {
      await onLetAgentDecide();
    } catch (cause) {
      setSubmissionError(formatError(cause));
    } finally {
      setDelegating(false);
    }
  };
  const skipButton = frame ? null : agentMayDecide ? (
    agentDeciding ? (
      <p
        role="status"
        className="m-0 inline-flex min-h-9 items-center gap-1.5 text-og-sm text-og-fg-muted"
        data-human-input-agent-deciding=""
      >
        <span aria-hidden="true" className="size-1.5 rounded-full bg-og-status-waiting" />
        {messages.agentDeciding ?? t("humanInputModel.yourAgentIsDeciding")}
      </p>
    ) : (
      <AnswerButton
        kind="quiet"
        decides={["agent decides", request.id]}
        disabled={busy || delegating}
        busy={delegating}
        data-human-input-let-agent-decide=""
        onDecide={() => void letAgentDecide()}
      >
        {messages.letAgentDecide ?? t("humanInputModel.letTheAgentDecide")}
      </AnswerButton>
    )
  ) : request.allowSkip ? (
    <AnswerButton
      kind="quiet"
      decides={["skip", request.id]}
      disabled={busy}
      onDecide={() => void submitResponse({ outcome: "skipped" })}
    >
      {resolvedSkipLabel}
    </AnswerButton>
  ) : null;

  if (collapsed) {
    return (
      <div
        data-human-input-request={request.id}
        data-human-input-collapsed=""
        aria-labelledby={titleId}
        className={cn(decisionCardClass, "flex items-center gap-3 px-3 py-2.5", className)}
      >
        <DecisionMark>
          <MessageCircleQuestionIcon />
        </DecisionMark>
        <div className="min-w-0 flex-1">
          <h2
            tabIndex={-1}
            id={titleId}
            className="m-0 truncate text-og-sm font-semibold text-og-fg outline-hidden"
          >
            {questionTitle !== null ? (
              <InlineMarkdown singleLine>{questionTitle}</InlineMarkdown>
            ) : (
              resolvedTitle
            )}
          </h2>
          {meta ? <p className="m-0 mt-0.5 truncate text-og-xs text-og-fg-subtle">{meta}</p> : null}
        </div>
        <DecisionButton
          kind="secondary"
          onClick={() => setCollapsed(false)}
          className="w-auto shrink-0 px-3 @md/decision:min-h-8"
        >
          {messages.expand}
          <ChevronDownIcon aria-hidden="true" className="size-3.5" />
        </DecisionButton>
      </div>
    );
  }

  return (
    <form
      data-human-input-request={request.id}
      data-human-input-step={multi ? step + 1 : undefined}
      onSubmit={(event) => void submit(event)}
      aria-labelledby={titleId}
      className={cn(frame?.surface ?? decisionCardClass, "flex flex-col", className)}
    >
      <header className={cn("flex items-start gap-3 pt-3.5", pad)}>
        {/* A narrow card gives its text the icon's width. */}
        {frame ? null : (
          <DecisionMark className="hidden @md/decision:inline-flex">
            <MessageCircleQuestionIcon />
          </DecisionMark>
        )}
        <div className="min-w-0 flex-1 pt-px">
          <h2
            tabIndex={-1}
            id={titleId}
            className={
              frame?.title ??
              "m-0 text-og-md font-semibold leading-snug text-balance text-og-fg outline-hidden [overflow-wrap:anywhere]"
            }
          >
            {resolvedTitle}
          </h2>
          {resolvedDescription ? (
            <div
              className={cn(
                "mt-0.5 text-og-sm leading-relaxed text-og-fg-muted [overflow-wrap:anywhere]",
                frame && "mt-2 text-og-fg-label",
              )}
            >
              {resolvedDescription}
            </div>
          ) : null}
          {meta ? <p className="m-0 mt-1 text-og-xs text-og-fg-subtle">{meta}</p> : null}
        </div>
        {frame ? null : (
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            aria-label={messages.collapse}
            title={messages.collapse}
            className="-mr-1.5 -mt-1 inline-flex size-8 shrink-0 items-center justify-center rounded-og-md text-og-fg-subtle transition-colors hover:bg-og-hover hover:text-og-fg focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/45 pointer-coarse:size-11"
          >
            <ChevronUpIcon aria-hidden="true" className="size-4" />
          </button>
        )}
      </header>

      {decision ? (
        <>
          {decision.question.skillReview ? (
            <div className={cn("min-w-0 pt-3", pad)}>{preview(decision.question)}</div>
          ) : null}
          {(decision.question.helpText && !headerShowsHelp) ||
          decision.accept.description ||
          decision.decline.description ? (
            <div
              className={cn(
                "space-y-1 pt-3 text-og-sm leading-relaxed text-og-fg-muted [overflow-wrap:anywhere]",
                pad,
              )}
            >
              {decision.question.label && decision.question.helpText && !headerShowsHelp ? (
                <p className="m-0">
                  <InlineMarkdown>{decision.question.helpText}</InlineMarkdown>
                </p>
              ) : null}
              {[decision.accept, decision.decline].map((option) =>
                option.description ? (
                  <p key={option.id} className="m-0">
                    <span className="font-medium text-og-fg">{option.label}</span>
                    {" · "}
                    <InlineMarkdown>{option.description}</InlineMarkdown>
                  </p>
                ) : null,
              )}
            </div>
          ) : null}
          {errorText ? (
            <p role="alert" className={cn("m-0 pt-3 text-og-sm text-og-status-failed", pad)}>
              {errorText}
            </p>
          ) : null}
          <footer
            className={frame?.footer ?? cn("pb-3.5 pt-3", decisionCardPad)}
            data-human-input-decision=""
          >
            <DecisionActions lead={skipButton}>
              {[decision.decline, decision.accept].map((option) => {
                const primary = option === decision.accept;
                const chosen = busy && decisionChoice === option.id;
                return (
                  <AnswerButton
                    key={option.id}
                    decides={["answer", request.id, option.id]}
                    kind={primary ? "primary" : "secondary"}
                    disabled={
                      busy ||
                      // Never saved before its files have been read.
                      (primary &&
                        Boolean(decision.question.skillReview) &&
                        !visibleReviews?.records[decision.question.id])
                    }
                    busy={chosen}
                    focusOnMount={!primary && autoFocus}
                    data-human-input-choice={option.id}
                    onDecide={() => {
                      setDecisionChoice(option.id);
                      void submitResponse({
                        outcome: "answered",
                        answers: [{ questionId: decision.question.id, values: [option.id] }],
                      });
                    }}
                  >
                    {chosen ? messages.submitting : option.label}
                  </AnswerButton>
                );
              })}
            </DecisionActions>
          </footer>
        </>
      ) : (
        <>
          <div ref={bodyRef} className={cn("min-w-0 pt-3", pad)}>
            <fieldset disabled={busy} className="m-0 min-w-0 border-0 p-0">
              {request.questions.map((question, index) => (
                <div
                  key={question.id}
                  data-human-input-question={question.id}
                  hidden={multi && index !== step}
                  className="flex flex-col gap-2"
                >
                  {preview(question)}
                  <QuestionControls
                    question={question}
                    questionNumber={!headerCarriesQuestion && multi ? index + 1 : null}
                    labelledBy={headerCarriesQuestion ? titleId : undefined}
                    draft={drafts[question.id] ?? emptyDraft()}
                    fieldId={`${formId}-${index}`}
                    error={validationErrors[question.id]}
                    messages={messages}
                    autoFocus={autoFocus && index === 0}
                    firstOption={index === 0}
                    showPromptChrome={!headerCarriesQuestion}
                    helpInHeader={headerShowsHelp && question === headerQuestion}
                    allowSkip={request.allowSkip}
                    busy={busy}
                    allowedSaveTo={secretSaveTargets}
                    newSecretsVault={request.newSecretsVault}
                    registerSecret={registerSecret(question.id)}
                    onSecretEdited={() => clearValidationError(question.id)}
                    onUpdate={(apply) => update(question.id, apply)}
                  />
                </div>
              ))}
            </fieldset>
          </div>

          {errorText ? (
            <p role="alert" className={cn("m-0 pt-3 text-og-sm text-og-status-failed", pad)}>
              {errorText}
            </p>
          ) : null}

          <footer className={frame?.footer ?? cn("pb-3.5 pt-3", decisionCardPad)}>
            <DecisionActions lead={skipButton} inline>
              {multi && step > 0 ? (
                <DecisionButton kind="secondary" disabled={busy} onClick={() => goToStep(step - 1)}>
                  {t("humanInputForm.back")}
                </DecisionButton>
              ) : null}
              <AnswerButton
                type="submit"
                kind="primary"
                decides={
                  multi && step < lastStep ? ["next", request.id, step] : ["send", request.id]
                }
                // On a card a press that sends nothing looks like one that did.
                disabled={
                  busy ||
                  (frame !== null && humanInputNothingToSend(request.questions, drafts, step))
                }
                busy={busy}
              >
                {busy
                  ? messages.submitting
                  : multi && step < lastStep
                    ? t("humanInputForm.next")
                    : frame !== null && humanInputSaysNone(request.questions, drafts)
                      ? t("humanInputModel.noneOfThese")
                      : resolvedSubmitLabel}
              </AnswerButton>
            </DecisionActions>
          </footer>
        </>
      )}
    </form>
  );
}

// Unambiguous approve/decline verbs only: "Continue with A" vs "Keep B" is a
// real choice between two options, not a yes/no decision.
const ACCEPT_WORDS = new Set(["approve", "approved", "yes", "confirm", "allow", "accept"]);
const DECLINE_WORDS = new Set(["cancel", "decline", "reject", "deny", "no", "don't", "dont"]);

function firstWord(label: string): string {
  return (
    label
      .trim()
      .toLowerCase()
      .replace(/[’]/g, "'")
      .split(/[\s,.:;!?()]+/)[0] ?? ""
  );
}

/**
 * A yes/no decision (an approval asked as a question): one required
 * single-choice question with exactly an accept and a decline option. It is
 * answered with two buttons; an "Other" free-text answer has no meaning for it,
 * and the composer still accepts a different instruction.
 */
export function binaryDecision(
  questions: readonly HumanInputQuestion[],
  { inferFromLabels = true }: { inferFromLabels?: boolean | undefined } = {},
): {
  question: HumanInputQuestion;
  accept: HumanInputQuestion["options"][number];
  decline: HumanInputQuestion["options"][number];
} | null {
  if (questions.length !== 1) return null;
  const question = questions[0]!;
  // The agent asked for a yes/no decision in its own words: the action first,
  // the way out second.
  if (
    question.confirm === true &&
    question.kind === "single_select" &&
    question.options.length === 2
  ) {
    return { question, accept: question.options[0]!, decline: question.options[1]! };
  }
  if (!inferFromLabels) return null;
  if (
    question.kind !== "single_select" ||
    question.skillReview ||
    // The runtime marks every choice question `allowOther`, so it is not a
    // signal here; a different answer goes through the composer instead.
    !question.required ||
    question.options.length !== 2
  )
    return null;
  const [first, second] = question.options as [
    HumanInputQuestion["options"][number],
    HumanInputQuestion["options"][number],
  ];
  const kind = (option: HumanInputQuestion["options"][number]) => {
    const word = firstWord(option.label);
    return ACCEPT_WORDS.has(word) ? "accept" : DECLINE_WORDS.has(word) ? "decline" : null;
  };
  const a = kind(first);
  const b = kind(second);
  if (a === "accept" && b === "decline") return { question, accept: first, decline: second };
  if (a === "decline" && b === "accept") return { question, accept: second, decline: first };
  return null;
}

function QuestionControls({
  question,
  questionNumber,
  labelledBy,
  draft,
  fieldId,
  error,
  messages,
  autoFocus,
  firstOption,
  showPromptChrome,
  helpInHeader,
  allowSkip,
  busy,
  allowedSaveTo,
  newSecretsVault,
  registerSecret,
  onSecretEdited,
  onUpdate,
}: {
  question: HumanInputQuestion;
  questionNumber: number | null;
  labelledBy: string | undefined;
  draft: HumanInputAnswerDraft;
  fieldId: string;
  error: string | undefined;
  messages: HumanInputFormMessages;
  autoFocus: boolean;
  firstOption: boolean;
  showPromptChrome: boolean;
  /** The card's header paragraph already shows this question's help text. */
  helpInHeader: boolean;
  allowSkip: boolean;
  busy: boolean;
  allowedSaveTo: readonly HumanInputSecretSaveTo[] | undefined;
  newSecretsVault: SessionHumanInputRequest["newSecretsVault"];
  registerSecret: (handle: SecretFieldHandle | null) => void;
  onSecretEdited: () => void;
  onUpdate: (apply: (draft: HumanInputAnswerDraft) => HumanInputAnswerDraft) => void;
}) {
  const framed = useDecisionFrame() !== null;
  const t = useOpenGeniText();
  const errorId = `${fieldId}-error`;
  const helpId = `${fieldId}-help`;
  const labelId = `${fieldId}-label`;
  const promptId = `${fieldId}-prompt`;
  const otherChoiceId = `${fieldId}-other-choice`;
  const otherLabelId = `${fieldId}-other-label`;
  const otherTextId = `${fieldId}-other-text`;
  const visibleLabel = question.label ?? question.prompt;
  const controlLabelId = showPromptChrome ? labelId : labelledBy;
  // Without its own prompt chrome, the help text still shows under the heading
  // when the header paragraph doesn't carry it (a host-provided description).
  const helpInBody = Boolean(question.helpText) && !showPromptChrome && !helpInHeader;
  const helpDescribedBy = question.helpText && (showPromptChrome || helpInBody) ? helpId : null;
  const hint =
    question.kind === "multi_select"
      ? messages.selectionHint(
          question.validation?.minSelections,
          question.validation?.maxSelections,
        )
      : null;
  const describedBy =
    [
      question.label && showPromptChrome ? promptId : null,
      helpDescribedBy,
      hint ? `${fieldId}-hint` : null,
      error ? errorId : null,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const selectOtherDraft = (current: HumanInputAnswerDraft): HumanInputAnswerDraft => ({
    ...current,
    otherSelected: true,
    ...(question.kind === "single_select" ? { values: [] } : {}),
  });
  return (
    <>
      {showPromptChrome ? (
        <>
          <div className="flex flex-wrap items-baseline gap-x-2">
            <label
              id={labelId}
              htmlFor={question.kind === "text" ? fieldId : undefined}
              className="min-w-0 text-og-sm font-medium text-og-fg [overflow-wrap:anywhere]"
            >
              {questionNumber === null ? null : (
                <span className="mr-1.5 tabular-nums text-og-fg-muted">{questionNumber}.</span>
              )}
              {questionNumber === null ? null : " "}
              <InlineMarkdown>{visibleLabel}</InlineMarkdown>
              {question.required && !allowSkip ? (
                <span aria-hidden className="ml-1 text-og-status-failed">
                  *
                </span>
              ) : !question.required ? (
                <span className="ml-1.5 text-og-xs font-normal text-og-fg-subtle">
                  {messages.optional}
                </span>
              ) : null}
            </label>
          </div>
          {question.label ? (
            <p id={promptId} className="text-og-sm text-og-fg-muted [overflow-wrap:anywhere]">
              <InlineMarkdown>{question.prompt}</InlineMarkdown>
            </p>
          ) : null}
          {question.helpText ? (
            <p id={helpId} className="text-og-xs text-og-fg-subtle [overflow-wrap:anywhere]">
              <InlineMarkdown>{question.helpText}</InlineMarkdown>
            </p>
          ) : null}
          {hint ? (
            <p id={`${fieldId}-hint`} className="text-og-xs text-og-fg-subtle">
              {hint}
            </p>
          ) : null}
        </>
      ) : (
        <>
          {!question.required && allowSkip === false ? (
            <p className="text-og-xs text-og-fg-subtle">{messages.optional}</p>
          ) : null}
          {helpInBody && question.helpText ? (
            <p id={helpId} className="mb-1 text-og-xs text-og-fg-subtle [overflow-wrap:anywhere]">
              <InlineMarkdown>{question.helpText}</InlineMarkdown>
            </p>
          ) : null}
          {hint ? (
            <p id={`${fieldId}-hint`} className="mb-1 text-og-xs text-og-fg-subtle">
              {hint}
            </p>
          ) : null}
        </>
      )}

      {question.kind === "secret" ? (
        question.secret ? (
          <SecretQuestionField
            question={question as HumanInputQuestion & { secret: HumanInputSecretSpec }}
            fieldId={fieldId}
            messages={messages}
            autoFocus={autoFocus}
            allowedSaveTo={allowedSaveTo}
            newSecretsVault={newSecretsVault}
            error={error}
            inHeader={!showPromptChrome}
            disabled={busy}
            describedBy={
              [question.label && showPromptChrome ? promptId : null, helpDescribedBy]
                .filter(Boolean)
                .join(" ") || undefined
            }
            register={registerSecret}
            onEdited={onSecretEdited}
          />
        ) : (
          <p className="text-og-sm text-og-fg-muted">{t("humanInputForm.thisQuestionCanTBe")}</p>
        )
      ) : question.kind === "text" ? (
        <textarea
          id={fieldId}
          value={draft.values[0] ?? ""}
          onChange={(event) =>
            onUpdate((current) => ({
              ...current,
              values: event.target.value ? [event.target.value] : [],
            }))
          }
          aria-invalid={Boolean(error)}
          aria-labelledby={controlLabelId}
          aria-describedby={describedBy}
          autoFocus={autoFocus}
          rows={3}
          placeholder={t("humanInputForm.typeYourAnswer")}
          className="min-h-20 w-full resize-y rounded-og-md border border-og-border bg-og-surface-1 px-3.5 py-2.5 text-og-sm leading-relaxed text-og-fg outline-hidden transition-[border-color,box-shadow] placeholder:text-og-fg-subtle focus:border-og-fg/50 focus:ring-2 focus:ring-og-accent/25 aria-[invalid=true]:border-og-status-failed/60 pointer-coarse:text-[16px]"
        />
      ) : (
        <div
          role={question.kind === "single_select" ? "radiogroup" : "group"}
          aria-labelledby={controlLabelId}
          aria-describedby={describedBy}
          className="flex flex-col gap-1.5"
        >
          {question.options.map((option, optionIndex) => {
            const checked = draft.values.includes(option.id);
            return (
              <label key={option.id} className={choiceRowClass(checked, true)}>
                <input
                  type={question.kind === "single_select" ? "radio" : "checkbox"}
                  name={question.kind === "single_select" ? fieldId : undefined}
                  autoFocus={autoFocus && firstOption && optionIndex === 0}
                  checked={checked}
                  onChange={(event) =>
                    onUpdate((current) => ({
                      ...current,
                      values:
                        question.kind === "single_select"
                          ? event.target.checked
                            ? [option.id]
                            : []
                          : event.target.checked
                            ? [...current.values, option.id]
                            : current.values.filter((value) => value !== option.id),
                      ...(question.kind === "single_select" && event.target.checked
                        ? { otherSelected: false }
                        : {}),
                    }))
                  }
                  className="sr-only"
                />
                <ChoiceIndicator multiple={question.kind !== "single_select"} checked={checked} />
                <span className="min-w-0 flex-1">
                  <span className="block text-og-sm font-medium leading-5 [overflow-wrap:anywhere]">
                    {option.label}
                    {option.recommended ? (
                      <span
                        data-human-input-recommended=""
                        className="ml-2 inline-flex -translate-y-px items-center rounded-full bg-og-accent/12 px-2 align-middle text-og-xs font-medium leading-[1.125rem] text-og-accent"
                      >
                        {t("humanInputForm.recommended")}
                      </span>
                    ) : null}
                  </span>
                  {option.description ? (
                    <span className="mt-0.5 block text-og-xs leading-[1.125rem] text-og-fg-muted [overflow-wrap:anywhere]">
                      <InlineMarkdown>{option.description}</InlineMarkdown>
                    </span>
                  ) : null}
                  {option.preview ? (
                    <span
                      data-human-input-preview=""
                      className={cn(
                        "mt-2 block whitespace-pre-wrap rounded-og-md bg-og-fg/[0.04] px-2.5 py-2 font-og-mono text-og-xs leading-[1.125rem] text-og-fg [overflow-wrap:anywhere]",
                        // A decision card scrolls by itself, and picking the choice may send this
                        // very text: all of it stands there.
                        !framed && "max-h-40 overflow-auto",
                      )}
                    >
                      {option.preview}
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
          {choiceOffersOther(question) ? (
            <div className={choiceRowClass(draft.otherSelected, false)}>
              <input
                id={otherChoiceId}
                type={question.kind === "single_select" ? "radio" : "checkbox"}
                name={question.kind === "single_select" ? fieldId : undefined}
                aria-labelledby={otherLabelId}
                checked={draft.otherSelected}
                autoFocus={autoFocus && firstOption && question.options.length === 0}
                onChange={(event) =>
                  onUpdate((current) => ({
                    ...current,
                    otherSelected: event.target.checked,
                    ...(question.kind === "single_select" && event.target.checked
                      ? { values: [] }
                      : {}),
                  }))
                }
                className="sr-only"
              />
              <label htmlFor={otherChoiceId} className="cursor-pointer">
                <ChoiceIndicator
                  multiple={question.kind !== "single_select"}
                  checked={draft.otherSelected}
                />
                <span id={otherLabelId} className="sr-only">
                  {messages.other}
                </span>
              </label>
              <span className="min-w-0 flex-1">
                <label htmlFor={otherTextId} className="sr-only">
                  {t("humanInputForm.otherAnswerForVisiblelabel", {
                    other: messages.other,
                    visibleLabel,
                  })}
                </label>
                <input
                  id={otherTextId}
                  type="text"
                  value={draft.other}
                  disabled={busy}
                  placeholder={t("humanInputForm.somethingElse")}
                  onClick={() => onUpdate(selectOtherDraft)}
                  onFocus={() => onUpdate(selectOtherDraft)}
                  onChange={(event) => {
                    const other = event.target.value;
                    onUpdate((current) => ({
                      ...selectOtherDraft(current),
                      other,
                    }));
                  }}
                  className="block w-full min-w-0 bg-transparent p-0 text-og-sm font-medium leading-5 text-og-fg outline-hidden placeholder:font-normal placeholder:text-og-fg-subtle disabled:opacity-50 pointer-coarse:text-[16px]"
                />
              </span>
            </div>
          ) : null}
        </div>
      )}
      {/* A secret field shows its error under the input, above Save to. */}
      {error && !(question.kind === "secret" && question.secret) ? (
        <p id={errorId} role="alert" className="text-og-xs text-og-status-failed">
          {error}
        </p>
      ) : null}
    </>
  );
}

/** One answer row: the whole row is the target, the selected row is outlined. */
