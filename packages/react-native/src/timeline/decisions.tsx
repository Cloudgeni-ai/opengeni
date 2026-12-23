import type {
  HumanInputAnswer,
  HumanInputQuestion,
  SessionHumanInputRequest,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import type { PendingApproval } from "@opengeni/react/session";
import {
  mcpElicitationKind,
  type McpElicitationAnswer,
} from "@opengeni/contracts/mcp-elicitation-model";
import {
  approvalAnswerLabels,
  approvalArgumentsText,
  approvalToolName,
  approveAllOffered,
  unchangedApproval,
  bulkApprovalDecisions,
  formatApprovalToolName,
  pendingApprovalReview,
  REVIEW_CLAMP_LINES,
  reviewConsequenceIcon,
  reviewFacts,
  type ApprovalReviewOutcome,
  type ReviewConsequenceIcon,
  type ReviewSampleIcon,
} from "@opengeni/react/approval-review-model";
import {
  answersFromDrafts,
  defaultHumanInputFormMessages,
  mergeHumanInputFormMessages,
  emptyDraft,
  humanInputAgentMayDecide,
  humanInputHeading,
  initialDrafts,
  isActionableHumanInputRequest,
  type HumanInputAnswerDraft,
  type HumanInputFormMessages,
} from "@opengeni/react/timeline-model";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import { createOpenGeniText, useOpenGeniText, type OpenGeniText } from "@opengeni/react/messages";
import {
  ActivityIndicator,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import {
  ClampedText,
  DecisionActions,
  DecisionButton,
  DecisionCard,
  DecisionLink,
  DecisionMark,
  DecisionMeta,
} from "./decision-card";
import { Icon, type NativeIconName } from "./icon";
import { NativeReviewChanges } from "./review-changes";
import { NativeSkillReview, type NativeSkillReviewLoader } from "./skill-review";
import type { NativeMarkdownRenderer } from "./message-timeline";
import { withAlpha } from "./primitives";
import { SecretQuestionField } from "./secret-field";
import {
  defaultSecretFieldMessages,
  initialSecretDraft,
  isSecretQuestion,
  secretSubmission,
  type SecretDraft,
  type SecretFieldMessages,
} from "./secret-field-model";
import { Selector } from "./selector";
import {
  fontStyle,
  HEADING_MAX_FONT_SCALE,
  useNativeTimelineTheme,
  useTextFieldSelectionColors,
  useTextLayoutKey,
} from "./theme";
import { useNativeTimelineMessages } from "./messages";
import {
  useApprovalReviews,
  type ApprovalReviewLoader,
  type ApprovalReviewState,
} from "./approval-reviews";
import { errorMessage } from "@opengeni/contracts/values";
import {
  initialMcpQuestionDraft,
  mcpQuestionAnswer,
  McpQuestionFields,
  type McpQuestionDraft,
} from "./mcp-question";
import { LabelText } from "./label-text";
import { TEXT_CONTROL_SLOP } from "./touch-target";
import { WholeWordText } from "./whole-word-text";

/* ----------------------------------------------------------------------------
   Decision surfaces: the web HumanInputForm (one question at a time, choice
   rows, Something else, Skip / Back / Next / Send) and the approval card, on
   the shared decision card, with the shared drafting and validation rules.
   -------------------------------------------------------------------------- */

export interface HumanInputCardProps {
  requests: SessionHumanInputRequest[];
  onSubmit: (requestId: string, response: SubmitHumanInputResponseRequest) => void | Promise<void>;
  respondingRequestId?: string | null | undefined;
  error?: string | null | undefined;
  /** The shared question-form catalog; hosts translate by overriding entries. */
  messages?: Partial<HumanInputFormMessages> | undefined;
  /** Copy for secret questions (Save to, Generate, show / hide). */
  secretMessages?: Partial<SecretFieldMessages> | undefined;
  /** The conversation's Markdown renderer, so questions read as the web form does. */
  renderMarkdown?: NativeMarkdownRenderer | undefined;
  /**
   * Reads one exact Skill revision, so a "Save this Skill?" question shows
   * what it saves: an update's changes against the revision it was proposed
   * against, a new Skill's files. Called with the proposal's reference, and
   * for an update with `revisionId` set to its `expectedRevisionId`.
   */
  loadSkillReview?: NativeSkillReviewLoader | undefined;
}

const HumanInputMessagesContext = createContext<HumanInputFormMessages>(
  defaultHumanInputFormMessages(createOpenGeniText()),
);
const SecretFieldMessagesContext = createContext<SecretFieldMessages>(
  defaultSecretFieldMessages(createOpenGeniText()),
);
const QuestionMarkdownContext = createContext<NativeMarkdownRenderer | undefined>(undefined);
const SkillReviewLoaderContext = createContext<NativeSkillReviewLoader | undefined>(undefined);

/** Emphasis, code, links, lists or line breaks: text a plain label would show raw. */
const MARKDOWN_SYNTAX = /[*_`#[\]]|https?:\/\/|\n/;

/**
 * Question copy as the web form shows it (inline Markdown, so links and
 * emphasis work). Plain text keeps the card's own type style; only copy that
 * actually carries Markdown goes through the conversation's renderer.
 */
function QuestionText({
  text,
  style,
  tone,
  prefix,
  suffix,
}: {
  text: string;
  style: TextStyle;
  tone: "body" | "muted";
  /** Plain lead-in kept outside the Markdown, such as a "2. " step number. */
  prefix?: string;
  suffix?: ReactNode;
}) {
  const render = useContext(QuestionMarkdownContext);
  // Callers build the style inline; keep it stable for the Markdown renderer.
  const styleKey = JSON.stringify(style);
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- keyed on the style's content
  const textStyle = useMemo(() => style, [styleKey]);
  if (!render || !MARKDOWN_SYNTAX.test(text))
    return (
      <Text style={style}>
        {prefix}
        {text}
        {suffix}
      </Text>
    );
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
      {prefix ? <Text style={style}>{prefix}</Text> : null}
      <View style={{ flexShrink: 1, minWidth: 0 }}>{render(text, { tone, textStyle })}</View>
      {suffix ? <Text style={style}>{suffix}</Text> : null}
    </View>
  );
}

/** One decision shell for pending requests, oldest first, "N of M" when stepping. */
export function HumanInputCard({
  requests,
  onSubmit,
  respondingRequestId = null,
  error,
  messages,
  secretMessages,
  renderMarkdown,
  loadSkillReview,
}: HumanInputCardProps) {
  const t = useOpenGeniText();
  const merged = useMemo(
    () => mergeHumanInputFormMessages(defaultHumanInputFormMessages(t), messages),
    [t, messages],
  );
  const mergedSecret = useMemo(
    () => ({ ...defaultSecretFieldMessages(t), ...secretMessages }),
    [secretMessages, t],
  );
  const batchTotal = useRef(0);
  const ordered = useMemo(() => {
    const now = Date.now();
    return requests
      .filter((request) => isActionableHumanInputRequest(request, now))
      .sort((a, b) => {
        const aAt = a.createdAt ? Date.parse(a.createdAt) : 0;
        const bAt = b.createdAt ? Date.parse(b.createdAt) : 0;
        return aAt !== bAt ? aAt - bAt : a.id.localeCompare(b.id);
      });
  }, [requests]);
  if (ordered.length === 0) {
    batchTotal.current = 0;
    return null;
  }
  batchTotal.current = Math.max(batchTotal.current, ordered.length);
  const active = ordered[0]!;
  const position = batchTotal.current - ordered.length + 1;
  return (
    <HumanInputMessagesContext.Provider value={merged}>
      <SecretFieldMessagesContext.Provider value={mergedSecret}>
        <QuestionMarkdownContext.Provider value={renderMarkdown}>
          <SkillReviewLoaderContext.Provider value={loadSkillReview}>
            <HumanInputForm
              key={active.id}
              request={active}
              progressLabel={
                batchTotal.current > 1
                  ? t("native.timeline.decisions.positionOfCurrent", {
                      position,
                      current: batchTotal.current,
                    })
                  : null
              }
              submitting={respondingRequestId !== null}
              error={error ?? null}
              onSubmit={(response) => onSubmit(active.id, response)}
            />
          </SkillReviewLoaderContext.Provider>
        </QuestionMarkdownContext.Provider>
      </SecretFieldMessagesContext.Provider>
    </HumanInputMessagesContext.Provider>
  );
}

function HumanInputForm({
  request,
  progressLabel,
  submitting,
  error,
  onSubmit,
}: {
  request: SessionHumanInputRequest;
  progressLabel: string | null;
  submitting: boolean;
  error: string | null;
  onSubmit: (response: SubmitHumanInputResponseRequest) => void | Promise<void>;
}) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const t = useOpenGeniText();
  const messages = useContext(HumanInputMessagesContext);
  const secretMessages = useContext(SecretFieldMessagesContext);
  const questions = request.questions;
  const total = questions.length;
  // Several questions are asked one at a time; every step stays mounted so
  // drafts and typed secrets survive moving back and forth.
  const [step, setStep] = useState(0);
  const current = Math.min(step, total - 1);
  const last = current === total - 1;
  const heading = humanInputHeading([questions[current]!], messages);
  const [drafts, setDrafts] = useState<Record<string, HumanInputAnswerDraft>>(() =>
    initialDrafts(questions),
  );
  // Secret values stay out of React state: keystrokes land in this ref, which
  // is emptied after a successful submit and when the form goes away.
  const secretValues = useRef<Record<string, string>>({});
  const secretClears = useRef<Record<string, () => void>>({});
  const secretRegistrars = useRef<Record<string, (clear: (() => void) | null) => void>>({});
  const [secretDrafts, setSecretDrafts] = useState<Record<string, SecretDraft>>(() =>
    Object.fromEntries(
      questions
        .filter(isSecretQuestion)
        .map((question) => [
          question.id,
          initialSecretDraft(question.secret, request.secretSaveTargets),
        ]),
    ),
  );
  useEffect(
    () => () => {
      secretValues.current = {};
    },
    [],
  );
  const registerSecretClear = useCallback((id: string) => {
    // One stable registrar per question, so the field's effect runs once.
    const existing = secretRegistrars.current[id];
    if (existing) return existing;
    const registrar = (clear: (() => void) | null) => {
      if (clear) secretClears.current[id] = clear;
      else delete secretClears.current[id];
    };
    secretRegistrars.current[id] = registrar;
    return registrar;
  }, []);
  const clearSecrets = () => {
    secretValues.current = {};
    for (const clear of Object.values(secretClears.current)) clear();
  };
  const [errors, setErrors] = useState<Record<string, string>>({});
  // Skill questions whose exact proposal has been read and checked: as on the
  // web, Save fails closed until then when this host can read Skills.
  const loadSkillReview = useContext(SkillReviewLoaderContext);
  const [verifiedSkills, setVerifiedSkills] = useState<Record<string, boolean>>({});
  const skillVerified = useCallback(
    (id: string, verified: boolean) =>
      setVerifiedSkills((existing) =>
        existing[id] === verified ? existing : { ...existing, [id]: verified },
      ),
    [],
  );
  const [collapsed, setCollapsed] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [inFlight, setInFlight] = useState(false);
  const busy = submitting || inFlight;

  const submit = async (response: SubmitHumanInputResponseRequest) => {
    setSubmitError(null);
    setInFlight(true);
    try {
      await onSubmit(response);
      clearSecrets();
    } catch (cause) {
      setSubmitError(errorMessage(cause));
    } finally {
      setInFlight(false);
    }
  };
  const validate = (subset: HumanInputQuestion[]) => {
    const result = answersFromDrafts(
      t,
      subset.filter((question) => !isSecretQuestion(question)),
      drafts,
      messages,
    );
    const secret = secretSubmission(subset, secretDrafts, secretValues.current, messages.required);
    const unreviewed = Object.fromEntries(
      subset
        .filter(
          (question) =>
            question.skillReview &&
            loadSkillReview &&
            !verifiedSkills[question.id] &&
            (drafts[question.id]?.values ?? []).includes("save"),
        )
        .map((question) => [
          question.id,
          question.skillReview?.removalOperationId
            ? t("humanInputForm.loadTheExactSkillProposal")
            : t("humanInputForm.loadTheExactSkillFiles"),
        ]),
    );
    return { result, secret, errors: { ...result.errors, ...secret.errors, ...unreviewed } };
  };
  const next = () => {
    const { errors: stepErrors } = validate([questions[current]!]);
    setErrors((existing) => ({ ...existing, ...stepErrors }));
    if (Object.keys(stepErrors).length === 0) setStep(current + 1);
  };
  const send = () => {
    const { result, secret, errors: nextErrors } = validate(questions);
    setErrors(nextErrors);
    const firstInvalid = questions.findIndex((question) => question.id in nextErrors);
    if (firstInvalid >= 0) {
      // Show the step that needs attention.
      setStep(firstInvalid);
      return;
    }
    const byQuestion = new Map<string, HumanInputAnswer>(
      [...result.answers, ...secret.answers].map((answer) => [answer.questionId, answer]),
    );
    void submit({
      outcome: "answered",
      answers: questions.flatMap((question) => byQuestion.get(question.id) ?? []),
      ...(secret.secretAnswers.length > 0 ? { secretAnswers: secret.secretAnswers } : {}),
    });
  };
  // The agent asked for a yes/no decision in its own words: two buttons, the
  // action first and the way out second.
  const confirm = confirmDecision(questions);
  const [choice, setChoice] = useState<string | null>(null);
  const decide = (optionId: string) => {
    if (!confirm) return;
    setChoice(optionId);
    void submit({
      outcome: "answered",
      answers: [{ questionId: confirm.question.id, values: [optionId] }],
    });
  };
  // Editing a question clears its validation message, as on web.
  const clearError = (id: string) =>
    setErrors((existing) => {
      if (!(id in existing)) return existing;
      const remaining = { ...existing };
      delete remaining[id];
      return remaining;
    });
  const update = (id: string, change: (draft: HumanInputAnswerDraft) => HumanInputAnswerDraft) => {
    setDrafts((existing) => ({
      ...existing,
      [id]: change(existing[id] ?? emptyDraft()),
    }));
    clearError(id);
  };
  const updateSecret = (
    question: HumanInputQuestion,
    change: (draft: SecretDraft) => SecretDraft,
  ) => {
    setSecretDrafts((existing) => ({
      ...existing,
      [question.id]: change(
        existing[question.id] ?? initialSecretDraft(question.secret, request.secretSaveTargets),
      ),
    }));
    clearError(question.id);
  };
  const setSecretValue = (id: string, value: string) => {
    secretValues.current[id] = value;
    if (value) clearError(id);
  };
  const meta = [
    total > 1 ? t("humanInputForm.questionOfTotal", { current: current + 1, total }) : null,
    progressLabel,
  ];
  const failure = submitError ?? error;

  return (
    <DecisionCard>
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          gap: 12,
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: collapsed ? 16 : 4,
        }}
      >
        <DecisionMark icon="message-circle-question" />
        <View style={{ flex: 1, minWidth: 0, paddingTop: 1 }}>
          <QuestionText
            text={heading.title}
            tone="body"
            style={{
              ...fontStyle(theme, 600),
              fontSize: theme.size.md,
              lineHeight: 22,
              color: c.fg,
            }}
          />
          {heading.description && !collapsed ? (
            <QuestionText
              text={heading.description}
              tone="muted"
              style={{
                ...fontStyle(theme),
                marginTop: 2,
                fontSize: theme.size.base,
                lineHeight: 19,
                color: c["fg-muted"],
              }}
            />
          ) : null}
          <DecisionMeta waiting parts={meta} />
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={collapsed ? messages.expand : messages.collapse}
          onPress={() => setCollapsed((value) => !value)}
          hitSlop={6}
          style={{
            width: 32,
            height: 32,
            marginRight: -6,
            borderRadius: theme.radius.md,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name={collapsed ? "chevron-down" : "chevron-up"} size={16} color={c["fg-muted"]} />
        </Pressable>
      </View>
      {collapsed ? null : (
        <View
          style={{
            paddingHorizontal: 16,
            paddingTop: 12,
            paddingBottom: 16,
            gap: 16,
          }}
        >
          {confirm
            ? confirm.options.map((option) =>
                option.description ? (
                  <Text
                    key={option.id}
                    style={{
                      ...fontStyle(theme),
                      fontSize: theme.size.base,
                      lineHeight: 20,
                      color: c["fg-muted"],
                    }}
                  >
                    <Text style={{ ...fontStyle(theme, 500), color: c.fg }}>{option.label}</Text>
                    {" \u00b7 "}
                    {option.description}
                  </Text>
                ) : null,
              )
            : null}
          {questions.map((question, index) => (
            <View
              key={question.id}
              style={index === current && !confirm ? null : { display: "none" }}
            >
              <QuestionControls
                question={question}
                draft={drafts[question.id] ?? emptyDraft()}
                error={isSecretQuestion(question) ? undefined : errors[question.id]}
                disabled={busy}
                onChange={(change) => update(question.id, change)}
                onSkillVerified={skillVerified}
              >
                {isSecretQuestion(question) ? (
                  <SecretQuestionField
                    question={question}
                    draft={
                      secretDrafts[question.id] ??
                      initialSecretDraft(question.secret, request.secretSaveTargets)
                    }
                    onDraft={(change) => updateSecret(question, change)}
                    onValue={(value) => setSecretValue(question.id, value)}
                    registerClear={registerSecretClear(question.id)}
                    messages={secretMessages}
                    allowedSaveTo={request.secretSaveTargets}
                    error={errors[question.id]}
                    disabled={busy}
                  />
                ) : null}
              </QuestionControls>
            </View>
          ))}
          {failure ? (
            <Text
              accessibilityRole="alert"
              style={{
                ...fontStyle(theme),
                fontSize: theme.size.sm,
                lineHeight: 18,
                color: c["status-failed"],
              }}
            >
              {failure}
            </Text>
          ) : null}
          <DecisionActions
            primary={
              confirm ? (
                <DecisionButton
                  kind="primary"
                  label={confirm.accept.label}
                  busy={busy && choice === confirm.accept.id}
                  disabled={busy}
                  onPress={() => decide(confirm.accept.id)}
                />
              ) : (
                <DecisionButton
                  kind="primary"
                  label={
                    !last
                      ? t("humanInputForm.next")
                      : busy
                        ? messages.submitting
                        : total === 1
                          ? (messages.submitOne ?? messages.submit)
                          : messages.submit
                  }
                  busy={last && busy}
                  disabled={busy}
                  onPress={last ? send : next}
                />
              )
            }
            secondary={
              confirm ? (
                <DecisionButton
                  label={confirm.decline.label}
                  busy={busy && choice === confirm.decline.id}
                  disabled={busy}
                  onPress={() => decide(confirm.decline.id)}
                />
              ) : current > 0 ? (
                <DecisionButton
                  label={t("humanInputForm.back")}
                  disabled={busy}
                  onPress={() => setStep(current - 1)}
                />
              ) : undefined
            }
            lead={
              humanInputAgentMayDecide(request) ? (
                <DecisionLink
                  label={messages.letAgentDecide ?? t("humanInputModel.letTheAgentDecide")}
                  disabled={busy}
                  onPress={() =>
                    void submit({
                      outcome: "skipped",
                      agentDecides: true,
                    } as SubmitHumanInputResponseRequest)
                  }
                />
              ) : request.allowSkip ? (
                <DecisionLink
                  label={messages.skip}
                  disabled={busy}
                  onPress={() =>
                    void submit({
                      outcome: "skipped",
                    } as SubmitHumanInputResponseRequest)
                  }
                />
              ) : null
            }
          />
        </View>
      )}
    </DecisionCard>
  );
}

/** An agent-marked yes/no decision: one single-choice question with two options. */
function confirmDecision(questions: readonly HumanInputQuestion[]): {
  question: HumanInputQuestion;
  options: HumanInputQuestion["options"];
  accept: HumanInputQuestion["options"][number];
  decline: HumanInputQuestion["options"][number];
} | null {
  const question = questions.length === 1 ? questions[0]! : null;
  if (
    !question ||
    question.confirm !== true ||
    question.kind !== "single_select" ||
    question.skillReview ||
    question.options.length !== 2
  )
    return null;
  return {
    question,
    options: question.options,
    accept: question.options[0]!,
    decline: question.options[1]!,
  };
}

function QuestionControls({
  question,
  draft,
  error,
  disabled,
  onChange,
  onSkillVerified,
  children,
}: {
  question: HumanInputQuestion;
  draft: HumanInputAnswerDraft;
  error?: string | undefined;
  disabled: boolean;
  onChange: (change: (draft: HumanInputAnswerDraft) => HumanInputAnswerDraft) => void;
  /** Whether a Skill question's exact proposal has been read and checked. */
  onSkillVerified?: ((questionId: string, verified: boolean) => void) | undefined;
  /** A control that replaces the built-in ones (the secret field). */
  children?: ReactNode;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const textFieldColors = useTextFieldSelectionColors();
  const c = theme.colors;
  const messages = useContext(HumanInputMessagesContext);
  const m = useNativeTimelineMessages();
  const loadSkillReview = useContext(SkillReviewLoaderContext);
  const questionId = question.id;
  const verifiedSkill = useCallback(
    (verified: boolean) => onSkillVerified?.(questionId, verified),
    [onSkillVerified, questionId],
  );
  const otherInput = useRef<ComponentRef<typeof TextInput>>(null);
  const multi = question.kind === "multi_select";
  const toggle = (value: string) =>
    onChange((existing) => {
      if (!multi) return { ...existing, values: [value], otherSelected: false };
      const has = existing.values.includes(value);
      return {
        ...existing,
        values: has
          ? existing.values.filter((entry) => entry !== value)
          : [...existing.values, value],
      };
    });
  const chooseOther = () =>
    onChange((existing) =>
      multi
        ? { ...existing, otherSelected: true }
        : { ...existing, values: [], otherSelected: true },
    );
  const hint = multi
    ? messages.selectionHint(question.validation?.minSelections, question.validation?.maxSelections)
    : null;
  const secondary: TextStyle = {
    ...fontStyle(theme),
    fontSize: theme.size.base,
    lineHeight: 19,
    color: c["fg-muted"],
  };
  // The heading already shows the help unless a label took the title.
  const help = question.helpText && question.label ? question.helpText : null;
  const row = (selected: boolean): ViewStyle => ({
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 12,
    minHeight: 48,
    // A chosen row's border is one point heavier; the padding keeps its content still.
    paddingHorizontal: selected ? 13 : 14,
    paddingVertical: selected ? 11 : 12,
    borderRadius: theme.radius.md,
    borderWidth: selected ? 2 : 1,
    borderColor: selected ? withAlpha(c.fg, 0.85) : c.border,
    backgroundColor: selected ? withAlpha(c.fg, 0.035) : c["surface-1"],
  });
  return (
    <View style={{ gap: 10 }}>
      {help ? <QuestionText text={help} tone="muted" style={secondary} /> : null}
      {question.skillReview && loadSkillReview ? (
        <NativeSkillReview
          reference={question.skillReview}
          load={loadSkillReview}
          onVerified={verifiedSkill}
        />
      ) : null}
      {hint ? (
        <Text
          style={{
            ...fontStyle(theme),
            fontSize: theme.size.sm,
            color: c["fg-muted"],
          }}
        >
          {hint}
        </Text>
      ) : null}
      {children ? (
        children
      ) : question.kind === "text" ? (
        <TextInput
          {...textFieldColors}
          accessibilityLabel={question.label ?? question.prompt}
          editable={!disabled}
          multiline
          value={draft.values[0] ?? ""}
          onChangeText={(text) => onChange((existing) => ({ ...existing, values: [text] }))}
          placeholder={m.typeYourAnswer}
          placeholderTextColor={c["fg-subtle"]}
          style={{
            ...fontStyle(theme),
            // 16pt: smaller text makes iOS zoom into the field.
            fontSize: 16,
            lineHeight: 22,
            color: c.fg,
            minHeight: 96,
            paddingHorizontal: 14,
            paddingTop: 12,
            paddingBottom: 12,
            borderRadius: theme.radius.md,
            borderWidth: 1,
            borderColor: error ? c["status-failed"] : c.border,
            backgroundColor: c["surface-1"],
            textAlignVertical: "top",
          }}
        />
      ) : (
        <View style={{ gap: 8 }}>
          {question.options.map((option) => {
            const selected = draft.values.includes(option.id);
            return (
              <Pressable
                key={option.id}
                accessibilityRole={multi ? "checkbox" : "radio"}
                accessibilityState={{ checked: selected, disabled }}
                accessibilityLabel={option.label}
                disabled={disabled}
                onPress={() => toggle(option.id)}
                style={({ pressed }) => [row(selected), pressed ? { opacity: 0.85 } : null]}
              >
                <Selector multi={multi} selected={selected} />
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text
                    style={{
                      ...fontStyle(theme, 500),
                      fontSize: theme.size.md,
                      lineHeight: 21,
                      color: c.fg,
                    }}
                  >
                    {option.label}
                  </Text>
                  {option.recommended ? (
                    <View
                      style={{
                        alignSelf: "flex-start",
                        marginTop: 2,
                        paddingHorizontal: 8,
                        paddingVertical: 1,
                        borderRadius: 999,
                        backgroundColor: c["accent-soft"],
                      }}
                    >
                      <Text
                        style={{
                          ...fontStyle(theme, 500),
                          fontSize: theme.size.sm,
                          lineHeight: 18,
                          color: c["accent-strong"],
                        }}
                      >
                        {t("humanInputForm.recommended")}
                      </Text>
                    </View>
                  ) : null}
                  {option.description ? (
                    <QuestionText text={option.description} tone="muted" style={secondary} />
                  ) : null}
                  {option.preview ? (
                    <ScrollView
                      nestedScrollEnabled
                      style={{
                        marginTop: 6,
                        maxHeight: 160,
                        borderRadius: theme.radius.md,
                        backgroundColor: withAlpha(c.fg, 0.04),
                      }}
                      contentContainerStyle={{ paddingHorizontal: 10, paddingVertical: 8 }}
                    >
                      <Text
                        style={{
                          ...fontStyle(theme, 400, "mono"),
                          fontSize: theme.size.sm,
                          lineHeight: 18,
                          color: c.fg,
                        }}
                      >
                        {option.preview}
                      </Text>
                    </ScrollView>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
          {question.allowOther ? (
            <Pressable
              accessibilityRole={multi ? "checkbox" : "radio"}
              accessibilityState={{ checked: draft.otherSelected, disabled }}
              accessibilityLabel={messages.other}
              disabled={disabled}
              onPress={() => {
                chooseOther();
                otherInput.current?.focus();
              }}
              style={[row(draft.otherSelected), { alignItems: "center", paddingVertical: 0 }]}
            >
              <Selector multi={multi} selected={draft.otherSelected} />
              <TextInput
                {...textFieldColors}
                ref={otherInput}
                accessibilityLabel={t("native.timeline.decisions.otherAnswerForLabel", {
                  label: question.label ?? question.prompt,
                })}
                editable={!disabled}
                value={draft.other}
                onFocus={chooseOther}
                onChangeText={(text) => onChange((existing) => ({ ...existing, other: text }))}
                placeholder={t("humanInputForm.somethingElse")}
                placeholderTextColor={c["fg-subtle"]}
                style={{
                  ...fontStyle(theme),
                  flex: 1,
                  minHeight: 46,
                  fontSize: 16,
                  color: c.fg,
                  paddingVertical: 10,
                }}
              />
            </Pressable>
          ) : null}
        </View>
      )}
      {error ? (
        <Text
          accessibilityRole="alert"
          style={{
            ...fontStyle(theme),
            fontSize: theme.size.sm,
            color: c["status-failed"],
          }}
        >
          {error}
        </Text>
      ) : null}
    </View>
  );
}

export interface ApprovalStripMessages {
  approve: string;
  reject: string;
  approved: string;
  rejected: string;
  /**
   * The card's quiet status line while one action waits ("Approval
   * needed"); several read "3 waiting".
   */
  status?: string | undefined;
  /** The tool's readable name, preferred over a runtime title only in the compact loading state. */
  formatToolName: (name: string) => string;
}

export const defaultApprovalStripMessages = (t: OpenGeniText): ApprovalStripMessages => ({
  approve: t("native.timeline.decisions.approve"),
  reject: t("native.timeline.decisions.reject"),
  approved: t("native.timeline.decisions.approved"),
  rejected: t("native.timeline.decisions.rejected"),
  formatToolName: (name) => formatApprovalToolName(t, name),
});

export interface ApprovalStripProps {
  approvals: PendingApproval[];
  /**
   * Folded into a one-line bar (title, status and a chevron) so the
   * conversation behind it can be read; a tap or an upward drag unfolds it.
   * The bar stays until every request is answered. Without it the strip
   * folds itself (`useApprovalStripCollapse`): a request not seen before
   * always arrives unfolded.
   */
  collapsed?: boolean | undefined;
  onCollapsedChange?: ((collapsed: boolean) => void) | undefined;
  /**
   * `answer` is present when approving answers its MCP server's question
   * (`approval.elicitation`): the answers and the round they answer. Send
   * both with the decision.
   */
  onDecide: (
    approvalId: string,
    decision: "approve" | "reject",
    answer?: McpElicitationAnswer,
  ) => void | Promise<void>;
  messages?: Partial<ApprovalStripMessages> | undefined;
  /**
   * The review each card shows, as the web `ApprovalSurface`'s `loadReview`
   * reads it: the server's (`client.getToolActionReview`) or the host's own
   * `ToolActionReview`, with a plain title, consequence and the fields worth
   * reading. While it loads the card shows what the call itself says and
   * holds Approve; resolving `null` (or a 404) keeps the standard card, and a
   * failed read shows the standard card with Try again. The approval decided
   * never changes.
   */
  loadReview?: ApprovalReviewLoader | undefined;
  /** Set false to show only the heading and account until the review arrives. Defaults to true. */
  showArgumentsWhileLoading?: boolean | undefined;
  /**
   * With several actions waiting, whether the stack offers "Approve all"
   * (default true). Turn it off when any waiting action should be approved
   * only on its own card, such as one that can't be undone; "Decline all"
   * stays.
   */
  allowApproveAll?: boolean | undefined;
}

/**
 * The scrolling part of an approval card. It is as tall as the review and
 * gives up height only when the card would not fit the room it is given (the
 * space between the chat header and the composer, keyboard included); then it
 * scrolls. The cue belongs to the scroll frame, not its content: on a short
 * screen, even a field's "Show all" link can be below the fold.
 */
function ReviewBody({ children }: { children: ReactNode }) {
  const { colors } = useNativeTimelineTheme();
  const ios = Platform.OS === "ios";
  // Android's persistentScrollbar stays visible. UIKit's indicator fades,
  // so use the measured viewport and content to keep a cue at rest on iOS.
  const [frame, setFrame] = useState(0);
  const [content, setContent] = useState(0);
  const [offset, setOffset] = useState(0);
  const overflow = content - frame;
  const showIndicator = ios && frame > 0 && overflow > 1;
  const thumbHeight = showIndicator ? Math.min(frame, Math.max(14, (frame * frame) / content)) : 0;
  const thumbTop = showIndicator
    ? (frame - thumbHeight) * Math.min(1, Math.max(0, offset / overflow))
    : 0;
  return (
    <View style={SHRINK}>
      <ScrollView
        style={SHRINK}
        contentContainerStyle={{ gap: 12 }}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        persistentScrollbar
        showsVerticalScrollIndicator={!ios}
        {...(ios
          ? {
              onLayout: ({ nativeEvent }) => setFrame(nativeEvent.layout.height),
              onContentSizeChange: (_width, height) => setContent(height),
              onScroll: ({ nativeEvent }) => setOffset(Math.round(nativeEvent.contentOffset.y)),
              scrollEventThrottle: 16,
            }
          : null)}
      >
        {children}
      </ScrollView>
      {showIndicator ? (
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            right: -8,
            width: 3,
            borderRadius: 2,
            backgroundColor: withAlpha(colors.fg, 0.08),
          }}
        >
          <View
            testID="og-review-scroll-thumb"
            style={{
              position: "absolute",
              top: thumbTop,
              height: thumbHeight,
              left: 0,
              right: 0,
              borderRadius: 2,
              backgroundColor: colors["fg-muted"],
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

/** What fills to the room it is given, and shrinks below its content to fit it. */
const SHRINK: ViewStyle = { flexShrink: 1, minHeight: 0 };

/**
 * The strip's frame: as tall as its cards, and no taller than the room its
 * container leaves. It shows one card at a time (several wait behind it, with
 * a pager), so the card's review can give up height between the pinned title
 * and buttons.
 */
function StripFrame({ children }: { children: ReactNode }) {
  return <View style={{ ...SHRINK, flexGrow: 0 }}>{children}</View>;
}

/**
 * Whether the approval strip is folded. It starts unfolded, and a request the
 * person has not seen yet unfolds it again, so nothing new arrives hidden.
 */
export function useApprovalStripCollapse(
  approvals: readonly { id: string }[],
): readonly [boolean, (collapsed: boolean) => void] {
  const [collapsed, setCollapsed] = useState(false);
  const seen = useRef(new Set<string>());
  const ids = approvals.map((approval) => approval.id).join("\n");
  useEffect(() => {
    let fresh = false;
    for (const id of ids ? ids.split("\n") : []) {
      if (seen.current.has(id)) continue;
      seen.current.add(id);
      fresh = true;
    }
    if (fresh) setCollapsed(false);
  }, [ids]);
  return [collapsed, setCollapsed] as const;
}

/** A vertical drag past this many points folds or unfolds the strip. */
const FOLD_DRAG_PX = 24;

/**
 * Touch handlers that fold (`down`) or unfold (`up`) on a vertical drag in
 * that direction, taken in the capture phase so the drag can start on a
 * button without pressing it.
 */
function useFoldDrag(direction: "up" | "down", onFold: () => void) {
  const latest = useRef(onFold);
  latest.current = onFold;
  return useMemo(() => {
    const sign = direction === "down" ? 1 : -1;
    return PanResponder.create({
      onMoveShouldSetPanResponderCapture: (_event, gesture) =>
        sign * gesture.dy > 8 && Math.abs(gesture.dy) > Math.abs(gesture.dx),
      onPanResponderRelease: (_event, gesture) => {
        if (sign * gesture.dy > FOLD_DRAG_PX || sign * gesture.vy > 0.3) latest.current();
      },
    }).panHandlers;
  }, [direction]);
}

/** The folded strip: one line that says what waits, and unfolds on a tap or an upward drag. */
function FoldedDecisionBar(props: {
  icon: NativeIconName;
  title: string;
  status: string;
  onExpand: () => void;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const drag = useFoldDrag("up", props.onExpand);
  return (
    <DecisionCard>
      <View {...drag}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${props.title}, ${props.status}`}
          accessibilityHint={t("native.timeline.decisions.showRequest")}
          accessibilityState={{ expanded: false }}
          onPress={props.onExpand}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            minHeight: 48,
            paddingLeft: 14,
            paddingRight: 12,
            paddingVertical: 8,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <Icon scaleWithText name={props.icon} size={16} color={c["fg-muted"]} />
          <Text
            numberOfLines={1}
            style={{
              ...fontStyle(theme, 600),
              flexShrink: 1,
              fontSize: theme.size.base,
              lineHeight: 20,
              color: c.fg,
            }}
          >
            {props.title}
          </Text>
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: c["status-waiting"],
            }}
          />
          <Text
            numberOfLines={1}
            style={{
              ...fontStyle(theme),
              flex: 1,
              fontSize: theme.size.sm,
              lineHeight: 18,
              color: c["fg-muted"],
            }}
          >
            {props.status}
          </Text>
          <Icon scaleWithText name="chevron-up" size={16} color={c["fg-muted"]} />
        </Pressable>
      </View>
    </DecisionCard>
  );
}

/** Folds an unfolded card: a chevron beside its title, and a downward drag on its header. */
function FoldButton({ onFold }: { onFold: () => void }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("native.timeline.decisions.hideRequest")}
      accessibilityState={{ expanded: true }}
      hitSlop={TEXT_CONTROL_SLOP}
      onPress={onFold}
      style={({ pressed }) => ({
        width: 30,
        height: 30,
        marginTop: -2,
        marginRight: -6,
        borderRadius: 15,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? withAlpha(theme.colors.fg, 0.08) : "transparent",
      })}
    >
      <Icon scaleWithText name="chevron-down" size={18} color={theme.colors["fg-muted"]} />
    </Pressable>
  );
}

/** A quiet text action beside the stack: Decline all, Approve all. */
function StackAction({
  label,
  onPress,
  disabled,
}: {
  label: string;
  onPress: () => void;
  disabled: boolean;
}) {
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 44,
        justifyContent: "center",
        paddingHorizontal: 10,
        borderRadius: theme.radius.md,
        opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      })}
    >
      <LabelText
        style={{
          ...fontStyle(theme, 500),
          fontSize: theme.size.sm,
          color: theme.colors["fg-muted"],
        }}
      >
        {label}
      </LabelText>
    </Pressable>
  );
}

/** One chevron of the stack's pager. */
function PagerButton({
  icon,
  label,
  disabled,
  onPress,
}: {
  icon: "chevron-left" | "chevron-right";
  label: string;
  disabled: boolean;
  onPress: () => void;
}) {
  const theme = useNativeTimelineTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      hitSlop={TEXT_CONTROL_SLOP}
      onPress={onPress}
      style={({ pressed }) => ({
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.35 : 1,
        backgroundColor: pressed ? withAlpha(theme.colors.fg, 0.08) : "transparent",
      })}
    >
      <Icon scaleWithText name={icon} size={16} color={theme.colors["fg-muted"]} />
    </Pressable>
  );
}

/** ‹ 1 of 3 ›: which of the waiting actions the card shows. */
function StackPager({
  index,
  count,
  onSelect,
}: {
  index: number;
  count: number;
  onSelect: (index: number) => void;
}) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  return (
    <View
      accessibilityLabel={t("approvalSurface.actionsToReview")}
      style={{ flexDirection: "row", alignItems: "center", gap: 2 }}
    >
      <PagerButton
        icon="chevron-left"
        label={t("approvalSurface.previousAction")}
        disabled={index === 0}
        onPress={() => onSelect(index - 1)}
      />
      <Text
        accessibilityLiveRegion="polite"
        style={{
          ...fontStyle(theme),
          fontSize: theme.size.sm,
          lineHeight: 18,
          color: theme.colors["fg-muted"],
          fontVariant: ["tabular-nums"],
        }}
      >
        {t("native.timeline.decisions.positionOfCurrent", {
          position: index + 1,
          current: count,
        })}
      </Text>
      <PagerButton
        icon="chevron-right"
        label={t("approvalSurface.nextAction")}
        disabled={index === count - 1}
        onPress={() => onSelect(index + 1)}
      />
    </View>
  );
}

/** Two card edges behind the card on top: more actions wait under it. */
function StackEdges() {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const edge: ViewStyle = {
    position: "absolute",
    borderRadius: theme.radius.lg,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c["surface-1"],
  };
  return (
    <>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ ...edge, left: 20, right: 20, top: 0, bottom: 24 }}
      />
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{ ...edge, left: 10, right: 10, top: 4, bottom: 12 }}
      />
    </>
  );
}

const SAMPLE_ICONS: Record<ReviewSampleIcon, NativeIconName> = {
  mail: "mail",
  conversation: "messages-square",
  record: "file-text",
};
const CONSEQUENCE_ICONS: Record<ReviewConsequenceIcon, NativeIconName> = {
  irreversible: "circle-alert",
  external: "send",
  note: "info",
};

/** What a review read settled to, as the shared bulk rule reads it. */
function bulkOutcome(state: ApprovalReviewState): ApprovalReviewOutcome | undefined {
  return state.status === "loaded"
    ? { kind: "review", review: state.review }
    : state.status === "missing"
      ? { kind: "legacy" }
      : state.status === "failed"
        ? { kind: "failed" }
        : undefined;
}

/**
 * The live decision strip: the readable review card of a pending tool
 * approval, as the web approval surface shows it. With several waiting it
 * shows one at a time: "3 waiting" with a ‹ 1 of 3 › pager in its status
 * line, two card edges behind it, and Decline all / Approve all under it. An
 * app action (a setting changed through chat) reads as a plain question
 * answered with Allow or Cancel; the raw arguments stay behind Details. A
 * call its MCP server paused to ask something shows that question and its
 * form instead.
 */
export function ApprovalStrip({
  approvals,
  onDecide,
  messages: overrides,
  loadReview,
  showArgumentsWhileLoading = true,
  collapsed: collapsedProp,
  onCollapsedChange,
  allowApproveAll = true,
}: ApprovalStripProps) {
  const t = useOpenGeniText();
  const messages = { ...defaultApprovalStripMessages(t), ...overrides };
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const reviews = useApprovalReviews(approvals, loadReview);
  const [ownCollapsed, setOwnCollapsed] = useApprovalStripCollapse(approvals);
  const collapsed = collapsedProp ?? ownCollapsed;
  const setCollapsed = (next: boolean) => {
    if (collapsedProp === undefined) setOwnCollapsed(next);
    onCollapsedChange?.(next);
  };
  const fold = () => setCollapsed(true);
  const foldDrag = useFoldDrag("down", fold);
  // At accessibility text sizes the status line and title scroll with the
  // review, so only the answer buttons are pinned and they always fit above
  // the composer, however small the screen. At ordinary sizes the title
  // stays pinned above the review as before.
  const headerScrolls = useTextLayoutKey() === "accessibility";
  const [pending, setPending] = useState<Record<string, "approve" | "reject">>({});
  const [settled, setSettled] = useState<Record<string, "approve" | "reject">>({});
  const [details, setDetails] = useState<Record<string, boolean>>({});
  // Per approval: whether its Details show the values sent, once toggled.
  const [sentToggled, setSentToggled] = useState<Record<string, boolean>>({});
  // A decision that did not go through (such as an action only its account's
  // owner can approve): its card says why and can send the same decision
  // again.
  const [failures, setFailures] = useState<
    Record<string, { message: string; decision: "approve" | "reject"; retry: () => void }>
  >({});
  // Answers in progress, each tied to the question it answers: a server that
  // asks again on the same call starts a fresh answer and a live card.
  const [answers, setAnswers] = useState<
    Record<string, { question: string; draft: McpQuestionDraft; problem: string | null }>
  >({});
  // Which waiting action the card shows; the first when it is gone.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [bulk, setBulk] = useState<{
    decision: "approve" | "reject";
    index: number;
    length: number;
  } | null>(null);
  const bulkRef = useRef(false);
  // A bulk run reads the latest waiting list between decisions.
  const latest = useRef(approvals);
  latest.current = approvals;
  // Taps land before the busy state re-renders: one request per card, however fast.
  const inFlight = useRef(new Set<string>());
  // A bulk run stops starting decisions once the strip has gone.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (approvals.length === 0) return null;
  const keyOf = (approval: PendingApproval) =>
    approval.elicitation ? `${approval.id}:${JSON.stringify(approval.elicitation)}` : approval.id;
  const decide = async (
    id: string,
    decision: "approve" | "reject",
    answer?: McpElicitationAnswer,
    key = id,
  ): Promise<boolean> => {
    if (inFlight.current.has(key) || !mounted.current) return false;
    inFlight.current.add(key);
    setPending((current) => ({ ...current, [key]: decision }));
    setFailures((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    try {
      await (answer ? onDecide(id, decision, answer) : onDecide(id, decision));
      if (mounted.current) setSettled((current) => ({ ...current, [key]: decision }));
      return true;
    } catch (error) {
      if (!mounted.current) return false;
      const message = error instanceof Error && error.message ? error.message : String(error);
      setFailures((current) => ({
        ...current,
        [key]: { message, decision, retry: () => void decide(id, decision, answer, key) },
      }));
      return false;
    } finally {
      inFlight.current.delete(key);
      if (mounted.current)
        setPending((current) => {
          const next = { ...current };
          delete next[key];
          return next;
        });
    }
  };
  // Each bulk decision includes exactly the actions whose own card would
  // offer it without asking anything more, as on the web.
  const eligible = { approve: [] as PendingApproval[], reject: [] as PendingApproval[] };
  const waitingOutcomes: (ApprovalReviewOutcome | undefined)[] = [];
  for (const approval of approvals) {
    const key = keyOf(approval);
    if (pending[key] || settled[key]) continue;
    const outcome = bulkOutcome(reviews.state(approval));
    waitingOutcomes.push(outcome);
    const decisions = bulkApprovalDecisions(approval, { loader: Boolean(loadReview), outcome });
    if (decisions.approve) eligible.approve.push(approval);
    if (decisions.reject) eligible.reject.push(approval);
  }
  // Never for a stack holding an action that can't be undone or reaches
  // outside; the host's `allowApproveAll` can only hide it further.
  const offerApproveAll =
    approveAllOffered(waitingOutcomes, allowApproveAll) && eligible.approve.length > 1;
  const decideAll = async (decision: "approve" | "reject") => {
    if (bulkRef.current || inFlight.current.size > 0) return;
    // The actions the person saw, as they saw them. One that arrives meanwhile
    // waits for its own decision; one that changes or goes is skipped.
    const snapshot = eligible[decision];
    if (snapshot.length < 2) return;
    bulkRef.current = true;
    const failed: string[] = [];
    for (const [index, seen] of snapshot.entries()) {
      if (!mounted.current) break;
      const current = unchangedApproval(seen, latest.current);
      if (!current) continue;
      setBulk({ decision, index, length: snapshot.length });
      // Each action is its own decision through the host's ordinary path.
      if (!(await decide(current.id, decision, undefined, keyOf(current)))) failed.push(current.id);
    }
    bulkRef.current = false;
    if (!mounted.current) return;
    setBulk(null);
    // A failure stays waiting; show it, with why.
    if (failed.length > 0) setSelectedId(failed[0]!);
  };
  const small = {
    ...fontStyle(theme),
    fontSize: theme.size.sm,
    lineHeight: 18,
  };
  const body = {
    ...fontStyle(theme),
    fontSize: theme.size.base,
    lineHeight: 20,
  };
  // A decided card leaves at once, before the host drops it from the list:
  // the next undecided action takes its place (the one after it, otherwise
  // the one before).
  const chosenIndex = Math.max(
    0,
    approvals.findIndex((approval) => approval.id === selectedId),
  );
  const undecided = (index: number) => !settled[keyOf(approvals[index]!)];
  let selectedIndex = chosenIndex;
  if (!undecided(chosenIndex)) {
    const after = approvals.findIndex((_, index) => index > chosenIndex && undecided(index));
    let before = -1;
    for (let index = chosenIndex - 1; index >= 0 && before < 0; index -= 1) {
      if (undecided(index)) before = index;
    }
    if (after >= 0) selectedIndex = after;
    else if (before >= 0) selectedIndex = before;
  }
  const approval = approvals[selectedIndex]!;
  const stacked = approvals.length > 1;
  const question = approval.elicitation ? JSON.stringify(approval.elicitation) : null;
  const key = keyOf(approval);
  const toolName = approvalToolName(approval);
  const answer = approvalAnswerLabels(t, toolName);
  const read = reviews.state(approval);
  const loading = read.status === "loading";
  const fallback = pendingApprovalReview(approval, {
    formatToolName: messages.formatToolName,
    approveLabel: answer?.approve ?? messages.approve,
    titleOnly:
      loading && !showArgumentsWhileLoading
        ? { t, hasHostFormatter: Boolean(overrides?.formatToolName) }
        : undefined,
  });
  const loaded = read.status === "loaded" ? read.review : undefined;
  // An app action's question keeps its Allow / Cancel answers.
  const review = loaded
    ? answer
      ? { ...loaded, approveLabel: answer.approve }
      : loaded
    : fallback;
  // The composer bounds the strip by the space under the chat header,
  // keyboard included (see `SessionComposer`), rather than a share of the
  // window: a card is as tall as its review until it would not fit.
  if (collapsed) {
    return (
      <FoldedDecisionBar
        icon={approval.elicitation ? "message-circle-question" : "shield-check"}
        title={review.title}
        status={
          stacked
            ? t("native.timeline.decisions.waitingCount", { count: approvals.length })
            : approval.elicitation
              ? t("approvalSurface.serverAsks", { server: approval.elicitation.server })
              : (messages.status ?? t("toolActionReview.approvalNeeded"))
        }
        onExpand={() => setCollapsed(false)}
      />
    );
  }
  const busy = Boolean(pending[key]) || Boolean(settled[key]) || bulk !== null;
  const facts = reviewFacts(review);
  const consequence = review.consequence?.trim() || undefined;
  const consequenceIcon = reviewConsequenceIcon(review);
  // A loaded review that offers a decision says whether Approve is offered
  // (only an account's owner may approve some actions). One read between
  // states offers none: the approval's own facts decide. A request without
  // recorded arguments keeps its Approve, as it always had here; only the
  // readable summary is unavailable.
  const reviewDecides =
    loaded !== undefined &&
    (loaded.availableActions.includes("approve") || loaded.availableActions.includes("reject"));
  const canApprove = reviewDecides
    ? loaded.availableActions.includes("approve")
    : fallback.availableActions.includes("approve") || approval.arguments === undefined || loading;
  // Details may already be open when a failed read is retried.
  const showDetails = review.detailsAvailable && details[approval.id] === true;
  const changes = review.changes ?? [];
  const otherFields = changes.length > 0 ? (review.otherFields ?? []) : [];
  // As on the web: open while some fields it sets show only as sent.
  const showSent = changes.length === 0 || (sentToggled[approval.id] ?? otherFields.length > 0);
  const payload = showDetails && showSent ? approvalArgumentsText(approval) : "";
  const approveLabel = loaded ? review.approveLabel : (answer?.approve ?? messages.approve);
  const rejectLabel = answer?.reject ?? messages.reject;
  const failure = failures[key];
  const answering =
    approval.elicitation && question
      ? (() => {
          const elicitation = approval.elicitation;
          const entry = answers[approval.id];
          const current =
            entry?.question === question
              ? entry
              : { question, draft: initialMcpQuestionDraft(elicitation), problem: null };
          return {
            elicitation,
            ...current,
            kind: mcpElicitationKind(elicitation),
            update: (draft: McpQuestionDraft, problem: string | null = null) =>
              setAnswers((all) => ({ ...all, [approval.id]: { question, draft, problem } })),
          };
        })()
      : null;
  const send = () => {
    if (!answering) return void decide(approval.id, "approve");
    const resolved = mcpQuestionAnswer(answering.elicitation, answering.draft);
    if (!resolved.ok) return answering.update(answering.draft, resolved.problem);
    answering.update(answering.draft);
    void decide(
      approval.id,
      "approve",
      { content: resolved.content, elicitationRound: answering.elicitation.round },
      key,
    );
  };
  const clamp = (text: string, style: TextStyle) => (
    <ClampedText
      text={text}
      lines={REVIEW_CLAMP_LINES}
      style={style}
      showAll={t("toolActionReview.showAll")}
      showLess={t("toolActionReview.showLess")}
    />
  );
  const header = (
    <View
      // A drag inside the scrolling review scrolls it; only a pinned
      // header folds the strip on a downward drag.
      {...(headerScrolls ? null : foldDrag)}
      style={{ gap: 4 }}
    >
      {/* The quiet status line, with the stack's pager and the fold at its end. */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 30 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <DecisionMeta
            waiting
            numberOfLines={headerScrolls ? undefined : 1}
            parts={[
              answering
                ? t("approvalSurface.serverAsks", { server: answering.elicitation.server })
                : stacked
                  ? t("native.timeline.decisions.waitingCount", { count: approvals.length })
                  : (messages.status ?? t("toolActionReview.approvalNeeded")),
              review.accountLabel,
            ]}
          />
        </View>
        {stacked ? (
          <StackPager
            index={selectedIndex}
            count={approvals.length}
            onSelect={(index) => setSelectedId(approvals[index]!.id)}
          />
        ) : null}
        <FoldButton onFold={fold} />
      </View>
      {/* Grows like a heading, and a word too wide for the line makes it
          grow less instead of splitting. */}
      <WholeWordText
        accessibilityRole="header"
        maxFontSizeMultiplier={HEADING_MAX_FONT_SCALE}
        style={{
          ...fontStyle(theme, 600),
          fontSize: theme.size.md,
          lineHeight: 22,
          color: c.fg,
        }}
      >
        {review.title}
      </WholeWordText>
    </View>
  );
  const bulkRow = bulk ? (
    <View
      accessibilityRole="progressbar"
      accessibilityState={{ busy: true }}
      style={{
        minHeight: 44,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
      }}
    >
      <ActivityIndicator size="small" color={c["fg-muted"]} />
      <Text style={{ ...small, color: c["fg-muted"] }}>
        {t(
          bulk.decision === "approve"
            ? "approvalSurface.approvingIndexOfLength"
            : "approvalSurface.decliningIndexOfLength",
          { index: bulk.index + 1, length: bulk.length },
        )}
      </Text>
    </View>
  ) : stacked && (eligible.reject.length > 1 || offerApproveAll) ? (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {eligible.reject.length > 1 ? (
        <StackAction
          // As above: pressed for these actions, so it never decides others.
          key={`reject:${eligible.reject.map(keyOf).join(" ")}`}
          label={t("approvalSurface.declineAll")}
          disabled={busy}
          onPress={() => void decideAll("reject")}
        />
      ) : null}
      {offerApproveAll ? (
        <StackAction
          key={`approve:${eligible.approve.map(keyOf).join(" ")}`}
          label={t("approvalSurface.approveAll", { length: eligible.approve.length })}
          disabled={busy}
          onPress={() => void decideAll("approve")}
        />
      ) : null}
    </View>
  ) : null;
  const card = (
    // A press runs whatever its button does when the finger lifts. Drawing a new
    // card for a new request (another question or other arguments on the same
    // call) ends a press that began on the old one.
    <DecisionCard
      key={JSON.stringify([approval.id, approval.name, approval.arguments, approval.elicitation])}
      accessibilityLabel={review.title}
      style={SHRINK}
    >
      <View style={{ padding: 16, paddingTop: 12, gap: 12, ...SHRINK }}>
        {headerScrolls ? null : header}
        {/* The title and the buttons stay pinned; a long review scrolls
            between them so the buttons are never pushed off screen. At
            accessibility sizes the title scrolls too. */}
        <ReviewBody>
          {headerScrolls ? header : null}
          {answering ? (
            <>
              <McpQuestionFields
                elicitation={answering.elicitation}
                draft={answering.draft}
                disabled={busy}
                onChange={(requestId, name, value) =>
                  answering.update({
                    ...answering.draft,
                    [requestId]: { ...answering.draft[requestId], [name]: value },
                  })
                }
              />
              {answering.problem ? (
                <Text accessibilityRole="alert" style={{ ...small, color: c["status-failed"] }}>
                  {answering.problem}
                </Text>
              ) : null}
            </>
          ) : null}
          {read.status === "failed" ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center" }}>
              <Text accessibilityRole="alert" style={{ ...small, color: c["fg-muted"] }}>
                {t("native.timeline.decisions.summaryUnavailable")}{" "}
              </Text>
              <DecisionLink
                label={t("approvalSurface.tryAgain")}
                onPress={() => reviews.retry(approval.id)}
              />
            </View>
          ) : null}
          {canApprove && review.approvedBy === "you" && !answering ? (
            <Text style={{ ...body, color: c.fg }}>{t("toolActionReview.onlyYouCanApprove")}</Text>
          ) : null}
          {facts.samples.length > 0 && !answering ? (
            <View style={{ gap: 6 }}>
              {/* The named records sit together in one quiet box, one row
                  each, each led by a small icon tile. */}
              <View
                accessibilityLabel={t("toolActionReview.includes")}
                testID="og-review-samples"
                style={{
                  overflow: "hidden",
                  borderRadius: theme.radius.md,
                  backgroundColor: withAlpha(c.fg, 0.035),
                }}
              >
                {facts.samples.map((sample, index) => (
                  <View
                    key={sample.id}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 12,
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      borderTopWidth: index === 0 ? 0 : 1,
                      borderTopColor: c.border,
                    }}
                  >
                    <View
                      accessibilityElementsHidden
                      importantForAccessibility="no-hide-descendants"
                      style={{
                        minWidth: 36,
                        minHeight: 36,
                        padding: 9,
                        alignItems: "center",
                        justifyContent: "center",
                        borderRadius: theme.radius.sm,
                        borderWidth: 1,
                        borderColor: c.border,
                        backgroundColor: c["surface-1"],
                      }}
                    >
                      <Icon
                        scaleWithText
                        name={SAMPLE_ICONS[facts.sampleIcon]}
                        size={16}
                        color={c["fg-muted"]}
                      />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <LabelText style={{ ...fontStyle(theme, 500), ...body, color: c.fg }}>
                        {sample.title}
                      </LabelText>
                      {sample.subtitle ? (
                        <LabelText style={{ ...small, color: c["fg-muted"] }}>
                          {sample.subtitle}
                        </LabelText>
                      ) : null}
                    </View>
                  </View>
                ))}
              </View>
              {facts.moreSamples > 0 ? (
                <Text style={{ ...small, color: c["fg-muted"] }}>
                  {t("toolActionReview.and")} {facts.moreSamples.toLocaleString(t.locale)}{" "}
                  {t("toolActionReview.more")}
                </Text>
              ) : null}
            </View>
          ) : null}
          {consequence && !answering ? (
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
              <View style={{ paddingTop: 2 }}>
                <Icon
                  scaleWithText
                  name={CONSEQUENCE_ICONS[consequenceIcon]}
                  size={16}
                  color={consequenceIcon === "note" ? c["fg-subtle"] : c["status-waiting"]}
                />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                {clamp(consequence, { ...body, color: c.fg })}
              </View>
            </View>
          ) : null}
          {facts.effects.length > 0 && !answering ? (
            <View accessibilityLabel={t("toolActionReview.alsoChanges")} style={{ gap: 2 }}>
              {facts.effects.map((effect) => (
                <Text key={effect} style={{ ...body, color: c.fg }}>
                  {"\u2022 "}
                  {effect}
                </Text>
              ))}
            </View>
          ) : null}
          {facts.shown.length > 0 && !answering ? (
            <View style={{ gap: 12 }}>
              {facts.shown.map((field) => (
                <View key={field.path} style={{ gap: 1 }}>
                  <Text style={{ ...small, color: c["fg-muted"] }}>{field.label}</Text>
                  {/* A long value shows six lines, the rest one tap away. */}
                  {field.protected ? (
                    <Text style={{ ...body, color: c["fg-muted"] }}>
                      {t("toolActionReview.hidden")}
                    </Text>
                  ) : (
                    clamp(field.preview, { ...body, color: c.fg })
                  )}
                </View>
              ))}
              {facts.hiddenFields > 0 ? (
                <Text style={{ ...small, color: c["fg-muted"] }}>
                  {facts.hiddenFields === 1
                    ? t("toolActionReview.n1MoreValue")
                    : t("toolActionReview.hiddenfieldsMoreValues", {
                        hiddenFields: facts.hiddenFields,
                      })}
                </Text>
              ) : null}
            </View>
          ) : null}
          {/* Why only Decline is offered, from what the review states, as on
              the web. Offering just Decline says nothing about the action's
              age. `approvedBy` names the account owner; a host's own plain
              reason (no `reasonCode`) stands alone. A coded policy reason
              says why the action asks first, not why it can't be approved,
              so it gets the neutral line, as does a review with no reason. */}
          {!canApprove && !answering ? (
            <Text style={{ ...body, color: c.fg }}>
              {review.approvedBy === "account_owner"
                ? review.accountOwnerLabel
                  ? t("toolActionReview.onlyNameCanApprove", {
                      name: review.accountOwnerLabel,
                    })
                  : t("toolActionReview.onlyTheAccountOwnerCanApprove")
                : (!review.reasonCode && review.reason.trim()) || t("toolActionReview.declineOnly")}
            </Text>
          ) : null}
          {/* An update's details lead with what it changes, as on the web;
              the values sent stay one tap away. */}
          {showDetails && changes.length > 0 ? (
            <View style={{ gap: 12 }}>
              {review.status === "pending" && review.changedSinceRequested ? (
                <View accessibilityRole="alert" style={{ gap: 2 }}>
                  <Text style={{ ...body, ...fontStyle(theme, 500), color: c.fg }}>
                    {t("toolActionReview.changedSinceRequested")}
                  </Text>
                  <Text style={{ ...small, color: c["fg-muted"] }}>
                    {t("toolActionReview.changedSinceRequestedDetail")}
                  </Text>
                </View>
              ) : null}
              <NativeReviewChanges changes={changes} />
              {otherFields.length > 0 ? (
                <Text style={{ ...small, color: c["fg-muted"] }}>
                  {t("toolActionReview.alsoSets", { fields: otherFields.join(", ") })}
                </Text>
              ) : null}
              <View style={{ flexDirection: "row" }}>
                <DecisionLink
                  label={
                    showSent
                      ? t("toolActionReview.hideSentValues")
                      : t("toolActionReview.showSentValues")
                  }
                  onPress={() => setSentToggled((all) => ({ ...all, [approval.id]: !showSent }))}
                />
              </View>
            </View>
          ) : null}
          {showDetails && showSent ? (
            <View
              style={{
                padding: 12,
                borderRadius: theme.radius.md,
                borderWidth: 1,
                borderColor: c.border,
                backgroundColor: withAlpha(c.fg, 0.035),
              }}
            >
              <Text
                selectable
                style={{
                  ...fontStyle(theme, 400, "mono"),
                  fontSize: theme.size.sm,
                  lineHeight: 20,
                  color: c["fg-muted"],
                }}
              >
                {payload}
              </Text>
            </View>
          ) : null}
        </ReviewBody>
        {failure ? (
          // Pinned above the buttons, so it is seen with them.
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center" }}>
            <Text accessibilityRole="alert" style={{ ...small, color: c["status-failed"] }}>
              {t(
                failure.decision === "approve"
                  ? "approvalSurface.couldntSendApproval"
                  : "approvalSurface.couldntSendDecline",
                { error: failure.message },
              )}{" "}
            </Text>
            <DecisionLink
              label={t("approvalSurface.tryAgain")}
              disabled={busy}
              onPress={failure.retry}
            />
          </View>
        ) : null}
        <DecisionActions
          pair
          style={{ marginTop: 4 }}
          primary={
            canApprove || answering ? (
              <DecisionButton
                kind="primary"
                label={
                  settled[key] === "approve"
                    ? messages.approved
                    : answering
                      ? answering.kind === "form"
                        ? t("approvalSurface.sendAnswer")
                        : t("approvalSurface.allow")
                      : approveLabel
                }
                busy={pending[key] === "approve"}
                disabled={busy || loading}
                onPress={send}
              />
            ) : undefined
          }
          secondary={
            <DecisionButton
              label={
                settled[key] === "reject"
                  ? messages.rejected
                  : answering
                    ? t("approvalSurface.decline")
                    : rejectLabel
              }
              busy={pending[key] === "reject"}
              disabled={busy}
              onPress={() => void decide(approval.id, "reject", undefined, key)}
            />
          }
          lead={
            loading ? (
              // The host's summary is on its way; Approve waits for it.
              <View
                accessibilityRole="progressbar"
                accessibilityLabel={t("approvalSurface.loadingActionDetails")}
                accessibilityState={{ busy: true }}
                style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 36 }}
              >
                <ActivityIndicator size="small" color={c["fg-subtle"]} />
                <Text style={{ ...small, color: c["fg-subtle"] }}>
                  {t("approvalSurface.loadingActionDetails")}
                </Text>
              </View>
            ) : review.detailsAvailable ? (
              <DecisionLink
                label={
                  showDetails ? t("approvalSurface.backToReview") : t("toolActionReview.details")
                }
                onPress={() =>
                  setDetails((current) => ({
                    ...current,
                    [approval.id]: !showDetails,
                  }))
                }
              />
            ) : null
          }
        />
      </View>
    </DecisionCard>
  );
  return (
    <StripFrame>
      {stacked ? (
        // Several waiting: two card edges peek out above the one on top.
        <View style={{ ...SHRINK, paddingTop: 8 }}>
          <StackEdges />
          {card}
        </View>
      ) : (
        card
      )}
      {bulkRow}
    </StripFrame>
  );
}
