import { MessageCircleQuestionIcon } from "lucide-react";
import { secretAnswerLabel } from "../../human-input-model";
import { cn } from "../../lib/cn";
import { useOpenGeniText } from "../../messages/runtime";
import { ActivityDisclosure, type HumanInputItem } from "../../timeline";
import { agentWorkHumanInputSummary } from "../../timeline/agent-work-human-input";
import { useEntranceAnimation } from "../../timeline/entrance";
import { CopyHoverFrame } from "../copy-button";
import { InlineMarkdown } from "../markdown";
import { SecretAnswerChip } from "../secret-ref-chip";
import { MESSAGE_BUBBLE_CLASS } from "./chrome";
import { humanInputConversationCopyText } from "./copy-text";
import { MessageFooterTime } from "./message-rows";

export function HumanInputConversationRow({ item }: { item: HumanInputItem }) {
  const t = useOpenGeniText();
  const enter = useEntranceAnimation();
  const multipleQuestions = Math.max(item.questions.length, item.answers.length) > 1;
  const questionNumberById = new Map(
    item.questions.map((question, index) => [question.id, index + 1]),
  );
  // The event says a person answered, not which one: never claim it was the viewer.
  const settledLabel =
    item.response.outcome === "answered"
      ? t("messageTimeline.youAnswered")
      : item.response.outcome === "skipped"
        ? item.response.agentDecides
          ? t("messageTimeline.youLetTheAgentDecide")
          : t("messageTimeline.skipped")
        : item.response.outcome === "expired"
          ? t("messageTimeline.expired")
          : t("messageTimeline.cancelled");
  const copyText = humanInputConversationCopyText(t, item, settledLabel);

  return (
    <div
      className={cn(enter && "animate-og-enter", "flex w-full flex-col gap-2.5")}
      data-human-input-history={item.requestId}
    >
      <div className="flex max-w-[90%] items-start gap-3 rounded-og-lg rounded-bl-og-xs border border-og-border bg-og-surface-1 px-3.5 py-3 sm:max-w-[82%]">
        <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-og-md bg-og-status-waiting/10 text-og-status-waiting">
          <MessageCircleQuestionIcon aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-og-xs font-medium text-og-fg-subtle">
            {t("messageTimeline.agentAsked")}
          </p>
          <div className="mt-1.5 space-y-3">
            {item.questions.length > 0 ? (
              item.questions.map((question, index) => (
                <div key={question.id}>
                  {question.label ? (
                    <p className="text-og-sm font-semibold text-og-fg [overflow-wrap:anywhere]">
                      {multipleQuestions ? (
                        <span className="mr-1.5 tabular-nums text-og-fg-muted">{index + 1}.</span>
                      ) : null}
                      {multipleQuestions ? " " : null}
                      {question.label}
                    </p>
                  ) : null}
                  <p
                    className={cn(
                      "text-og-md leading-6 text-og-fg [overflow-wrap:anywhere]",
                      question.label && "mt-0.5 text-og-sm text-og-fg-muted",
                    )}
                  >
                    {!question.label && multipleQuestions ? (
                      <span className="mr-1.5 tabular-nums text-og-fg-muted">{index + 1}.</span>
                    ) : null}
                    {!question.label && multipleQuestions ? " " : null}
                    <InlineMarkdown>{question.prompt}</InlineMarkdown>
                  </p>
                </div>
              ))
            ) : (
              <p className="text-og-sm text-og-fg-muted">
                {t("messageTimeline.theAgentRequestedStructuredInput")}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="flex justify-end">
        <CopyHoverFrame
          copyText={copyText}
          label={t("messageTimeline.copyAnswer")}
          className="w-fit max-w-[90%] min-w-0 sm:max-w-[82%]"
          touchActions="tap"
          trailing={<MessageFooterTime occurredAt={item.occurredAt} />}
        >
          <div className={MESSAGE_BUBBLE_CLASS}>
            <p className="text-og-xs font-medium text-og-fg-subtle">{settledLabel}</p>
            {item.response.outcome === "answered" ? (
              <div className="mt-1.5 space-y-3">
                {item.answers.length > 0 ? (
                  item.answers.map((answer, answerIndex) => (
                    <div key={answer.questionId}>
                      {multipleQuestions ? (
                        <p className="text-og-sm font-semibold text-og-fg">
                          <span className="mr-1.5 tabular-nums text-og-fg-muted">
                            {questionNumberById.get(answer.questionId) ?? answerIndex + 1}.
                          </span>{" "}
                          {answer.label}
                        </p>
                      ) : null}
                      <div className={cn("text-og-md text-og-fg", multipleQuestions && "mt-0.5")}>
                        {answer.secret ? (
                          <SecretAnswerChip
                            result={answer.secret}
                            label={secretAnswerLabel(t, answer.secret)}
                          />
                        ) : answer.values.length > 1 ? (
                          <ul className="list-disc space-y-0.5 pl-5">
                            {answer.values.map((value) => (
                              <li key={`${answer.questionId}-${value}`}>{value}</li>
                            ))}
                          </ul>
                        ) : (
                          <p>{answer.values[0] || t("messageTimeline.answered")}</p>
                        )}
                      </div>
                    </div>
                  ))
                ) : (
                  <p>{t("messageTimeline.answered")}</p>
                )}
              </div>
            ) : null}
          </div>
        </CopyHoverFrame>
      </div>
    </div>
  );
}

/**
 * A question an agent (such as a sub-session's parent) answered or skipped: one
 * quiet work row, "Asked  Target branch → main", that opens to the full
 * question and answer. Nothing sits on the person's side.
 */
export function AgentWorkHumanInputRow({ item }: { item: HumanInputItem }) {
  const t = useOpenGeniText();
  const multipleQuestions = Math.max(item.questions.length, item.answers.length) > 1;
  const questionNumberById = new Map(
    item.questions.map((question, index) => [question.id, index + 1]),
  );
  const skipped = item.response.outcome === "skipped";
  const byLine = skipped ? t("messageTimeline.agentSkipped") : t("messageTimeline.agentAnswered");
  const summary = agentWorkHumanInputSummary(item, {
    answered: t("messageTimeline.answered"),
    skipped: t("messageTimeline.skipped"),
    secretSaved: (secret) => secretAnswerLabel(t, secret),
  });
  return (
    <div data-human-input-history={item.requestId} data-og-agent-answered="">
      <ActivityDisclosure
        icon={<MessageCircleQuestionIcon className="size-3.5" />}
        title={t("messageTimeline.asked")}
        preview={summary}
      >
        <div className="flex flex-col gap-3 text-og-sm leading-6">
          {item.questions.map((question, index) => (
            <div key={question.id} className="min-w-0">
              {question.label ? (
                <p className="font-medium text-og-fg [overflow-wrap:anywhere]">
                  {multipleQuestions ? (
                    <span className="mr-1.5 tabular-nums text-og-fg-muted">{index + 1}.</span>
                  ) : null}
                  {question.label}
                </p>
              ) : null}
              <p className="text-og-fg-muted [overflow-wrap:anywhere]">
                {!question.label && multipleQuestions ? (
                  <span className="mr-1.5 tabular-nums">{index + 1}.</span>
                ) : null}
                <InlineMarkdown>{question.prompt}</InlineMarkdown>
              </p>
            </div>
          ))}
          <div className="min-w-0">
            <p className="text-og-xs font-medium text-og-fg-subtle">{byLine}</p>
            {item.response.outcome === "answered" ? (
              <div className="mt-1 space-y-1.5 text-og-fg">
                {item.answers.length > 0 ? (
                  item.answers.map((answer, answerIndex) => (
                    <div key={answer.questionId} className="min-w-0 [overflow-wrap:anywhere]">
                      {multipleQuestions ? (
                        <span className="mr-1.5 tabular-nums text-og-fg-muted">
                          {questionNumberById.get(answer.questionId) ?? answerIndex + 1}.
                        </span>
                      ) : null}
                      {answer.secret ? (
                        <SecretAnswerChip
                          result={answer.secret}
                          label={secretAnswerLabel(t, answer.secret)}
                        />
                      ) : (
                        answer.values.join(", ") || t("messageTimeline.answered")
                      )}
                    </div>
                  ))
                ) : (
                  <p>{t("messageTimeline.answered")}</p>
                )}
              </div>
            ) : null}
          </div>
        </div>
      </ActivityDisclosure>
    </div>
  );
}
