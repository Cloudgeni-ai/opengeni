import { errorMessage } from "@opengeni/contracts/values";
import { useOpenGeniText } from "@opengeni/react/messages";
import {
  type HumanInputAnswerDraft,
  type HumanInputFormMessages,
  answersFromDrafts,
  defaultHumanInputFormMessages,
  emptyDraft,
  humanInputNothingToSend,
  humanInputSaysNone,
  humanInputAgentMayDecide,
  humanInputHeading,
  initialDrafts,
  isActionableHumanInputRequest,
  mergeHumanInputFormMessages,
  secretAnswerRefusalText,
} from "@opengeni/react/timeline-model";
import type {
  HumanInputAnswer,
  HumanInputQuestion,
  SessionHumanInputRequest,
  SubmitHumanInputResponseRequest,
} from "@opengeni/sdk";
import {
  type ComponentRef,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Pressable,
  ScrollView,
  Text,
  TextInput,
  type TextStyle,
  View,
  type ViewStyle,
} from "react-native";
import {
  DecisionActions,
  DecisionButton,
  DecisionCard,
  DecisionLink,
  DecisionMark,
  DecisionMeta,
} from "../decision-card";
import { FramedDecision, useDecisionFrame } from "../decision-frame";
import { Icon } from "../icon";
import type { NativeMarkdownRenderer } from "../message-timeline/types";
import { useNativeTimelineMessages } from "../messages";
import { withAlpha } from "../primitives";
import { SecretQuestionField } from "../secret-field";
import {
  type SecretDraft,
  type SecretFieldMessages,
  defaultSecretFieldMessages,
  initialSecretDraft,
  isSecretQuestion,
  secretSubmission,
} from "../secret-field-model";
import { Selector } from "../selector";
import { NativeSkillReview, type NativeSkillReviewLoader } from "../skill-review";
import {
  HEADING_MAX_FONT_SCALE,
  fontStyle,
  useNativeTimelineTheme,
  useTextFieldSelectionColors,
} from "../theme";
import {
  HumanInputMessagesContext,
  QuestionMarkdownContext,
  QuestionText,
  SecretFieldMessagesContext,
  SkillReviewLoaderContext,
} from "./messages";

/* ----------------------------------------------------------------------------
   Decision surfaces: the web HumanInputForm (one question at a time, choice
   rows, Something else, Skip / Back / Next / Send) and the approval card, on
   the shared decision card, with the shared drafting and validation rules.
   -------------------------------------------------------------------------- */

export interface HumanInputCardProps {
  requests: SessionHumanInputRequest[];
  /**
   * Send the answer, and reject when it doesn't get through. Resolve `false`
   * when the person chose not to go on after all and nothing was sent: the form
   * then stays as it was.
   */
  onSubmit: (
    requestId: string,
    response: SubmitHumanInputResponseRequest,
  ) => void | false | Promise<void | false>;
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
  /** Keeps what is picked and typed while the form is away; never a secret. */
  keep?: QuestionDrafts | undefined;
}

export type QuestionDrafts = {
  read: (requestId: string) => Record<string, HumanInputAnswerDraft> | undefined;
  write: (requestId: string, drafts: Record<string, HumanInputAnswerDraft>) => void;
};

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
  keep,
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
              keep={keep}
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
  keep,
  onSubmit,
}: {
  request: SessionHumanInputRequest;
  progressLabel: string | null;
  submitting: boolean;
  error: string | null;
  keep: QuestionDrafts | undefined;
  onSubmit: (response: SubmitHumanInputResponseRequest) => void | false | Promise<void | false>;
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
  const [drafts, setDrafts] = useState<Record<string, HumanInputAnswerDraft>>(() => ({
    ...initialDrafts(questions),
    ...keep?.read(request.id),
  }));
  useEffect(() => keep?.write(request.id, drafts), [drafts, keep, request.id]);
  const framed = useDecisionFrame() !== null;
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
  // In a frame the card is on its way as soon as it is answered, and says so.
  const busy = !framed && (submitting || inFlight);

  const submit = async (response: SubmitHumanInputResponseRequest) => {
    setSubmitError(null);
    setInFlight(true);
    try {
      if ((await onSubmit(response)) !== false) clearSecrets();
    } catch (cause) {
      setSubmitError(secretAnswerRefusalText(cause) ?? errorMessage(cause));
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
  const confirmId = confirm?.question.id;
  const confirmVerified = useCallback(
    (verified: boolean) => {
      if (confirmId) skillVerified(confirmId, verified);
    },
    [confirmId, skillVerified],
  );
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
  // The host's error says what the server answered; the thrown one only that it failed.
  const failure = error ?? submitError;

  const content = (
    <>
      {confirm
        ? confirm.options.map((option) =>
            option.description ? (
              <Text
                key={option.id}
                style={{
                  ...fontStyle(theme),
                  fontSize: theme.size.base,
                  lineHeight: framed ? 22 : 20,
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
      {confirm?.question.skillReview && loadSkillReview ? (
        <NativeSkillReview
          reference={confirm.question.skillReview}
          load={loadSkillReview}
          onVerified={confirmVerified}
        />
      ) : null}
      {questions.map((question, index) => (
        <View key={question.id} style={index === current && !confirm ? null : { display: "none" }}>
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
                newSecretsVault={request.newSecretsVault}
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
    </>
  );
  const actions = (
    <DecisionActions
      primary={
        confirm ? (
          <DecisionButton
            kind="primary"
            label={confirm.accept.label}
            busy={busy && choice === confirm.accept.id}
            // Never saved before its files have been read.
            disabled={
              busy ||
              (Boolean(confirm.question.skillReview) &&
                Boolean(loadSkillReview) &&
                !verifiedSkills[confirm.question.id])
            }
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
                  : framed && humanInputSaysNone(questions, drafts)
                    ? t("humanInputModel.noneOfThese")
                    : total === 1
                      ? (messages.submitOne ?? messages.submit)
                      : messages.submit
            }
            busy={last && busy}
            // On a card a press that sends nothing looks like one that did.
            disabled={busy || (framed && humanInputNothingToSend(questions, drafts, current))}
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
        // In a frame the card itself offers what isn't an answer.
        framed ? null : humanInputAgentMayDecide(request) ? (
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
  );
  if (framed) {
    return (
      <FramedDecision actions={actions} question={questions[current]?.id}>
        <View style={{ gap: 8 }}>
          <QuestionText
            text={heading.title}
            tone="body"
            maxFontSizeMultiplier={HEADING_MAX_FONT_SCALE}
            style={{
              ...fontStyle(theme, 600),
              fontSize: 20,
              lineHeight: 26,
              letterSpacing: -0.24,
              color: c.fg,
            }}
          />
          {heading.description ? (
            <QuestionText
              text={heading.description}
              tone="muted"
              style={{
                ...fontStyle(theme),
                fontSize: theme.size.base,
                lineHeight: 22,
                color: c["fg-label"],
              }}
            />
          ) : null}
          <DecisionMeta parts={meta} />
        </View>
        {content}
      </FramedDecision>
    );
  }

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
            maxFontSizeMultiplier={HEADING_MAX_FONT_SCALE}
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
          {content}
          {actions}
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

/** What a choice comes to, such as the text it would send. */
function OptionPreview({ text, whole }: { text: string; whole: boolean }) {
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const box: ViewStyle = {
    marginTop: 6,
    borderRadius: theme.radius.md,
    backgroundColor: withAlpha(c.fg, 0.04),
  };
  const inside: ViewStyle = { paddingHorizontal: 10, paddingVertical: 8 };
  const words = (
    <Text
      style={{
        ...fontStyle(theme, 400, "mono"),
        fontSize: theme.size.sm,
        lineHeight: 18,
        color: c.fg,
      }}
    >
      {text}
    </Text>
  );
  // A decision card scrolls by itself, and picking the choice may send this
  // very text: all of it stands there.
  return whole ? (
    <View style={[box, inside]}>{words}</View>
  ) : (
    <ScrollView
      nestedScrollEnabled
      style={[box, { maxHeight: 160 }]}
      contentContainerStyle={inside}
    >
      {words}
    </ScrollView>
  );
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
  const framed = useDecisionFrame() !== null;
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
      {question.skillReview && !question.confirm && loadSkillReview ? (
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
                  <OptionName label={option.label} recommended={option.recommended === true} />
                  {option.description ? (
                    <QuestionText text={option.description} tone="muted" style={secondary} />
                  ) : null}
                  {option.preview ? <OptionPreview text={option.preview} whole={framed} /> : null}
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

/** A choice's label and its "Recommended" mark. */
function OptionName(props: { label: string; recommended: boolean }) {
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const framed = useDecisionFrame() !== null;
  const name = (
    <>
      <Text
        style={{
          ...fontStyle(theme, 500),
          fontSize: theme.size.md,
          lineHeight: 21,
          color: c.fg,
        }}
      >
        {props.label}
      </Text>
      {props.recommended ? (
        <View
          style={{
            alignSelf: framed ? "center" : "flex-start",
            marginTop: framed ? 0 : 2,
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
    </>
  );
  // In a frame the mark stands beside its label while there is room.
  return framed ? (
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: 8, rowGap: 2 }}>{name}</View>
  ) : (
    name
  );
}
