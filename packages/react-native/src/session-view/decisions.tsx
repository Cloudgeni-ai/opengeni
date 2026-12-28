import type {
  ChatClient,
  HumanInputAnswer,
  HumanInputQuestion,
  SessionHumanInputRequest,
} from "@opengeni/sdk";
import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import type { OpenGeniNativeLabels, OpenGeniNativeTheme } from "../presentation";
import { LabelText } from "../timeline/label-text";
import type { OpenGeniNativeSessionController } from "../use-native-session";
import {
  type NativeHumanInputDraft,
  boundedJson,
  emptyHumanInputDraft,
  nativeHumanInputRequestPreview,
  validateHumanInputAnswers,
} from "../view-model";
import { ActionButton } from "./action-button";
import { styles } from "./styles";

export function ApprovalSurface({
  controller,
  labels,
  theme,
}: {
  controller: OpenGeniNativeSessionController<ChatClient>;
  labels: OpenGeniNativeLabels;
  theme: OpenGeniNativeTheme;
}) {
  return (
    <View
      pointerEvents="auto"
      style={[
        styles.approvalSurface,
        { backgroundColor: theme.colors.warningSurface, borderColor: theme.colors.warning },
      ]}
    >
      <Text style={[styles.actionTitle, { color: theme.colors.text }]}>
        {labels.approvalsTitle}
      </Text>
      {controller.approvals.map((approval) => (
        <View key={approval.id} style={styles.approvalItem}>
          <Text style={[styles.cardTitle, { color: theme.colors.text }]}>{approval.name}</Text>
          <Text
            numberOfLines={3}
            selectable
            style={[styles.codeText, { color: theme.colors.secondaryText }]}
          >
            {boundedJson(approval.arguments)}
          </Text>
          <View style={styles.buttonRow}>
            <ActionButton
              label={labels.deny}
              onPress={() => void controller.control.reject(approval.id)}
              theme={theme}
              variant="danger"
              disabled={controller.control.responding}
            />
            <ActionButton
              label={labels.approve}
              onPress={() => void controller.control.approve(approval.id)}
              theme={theme}
              disabled={controller.control.responding}
            />
          </View>
        </View>
      ))}
    </View>
  );
}

export function HumanInputWorkspace({
  expanded,
  labels,
  onRespond,
  onToggle,
  requests,
  respondingRequestId,
  theme,
}: {
  expanded: boolean;
  labels: OpenGeniNativeLabels;
  onRespond: (
    requestId: string,
    response: { outcome: "answered"; answers: HumanInputAnswer[] } | { outcome: "skipped" },
  ) => void;
  onToggle: () => void;
  requests: readonly SessionHumanInputRequest[];
  respondingRequestId: string | null;
  theme: OpenGeniNativeTheme;
}) {
  const preview = nativeHumanInputRequestPreview(requests);
  const identityLabel = preview ? `${labels.questionsTitle}: ${preview}` : labels.questionsTitle;

  return (
    <View
      style={expanded ? styles.humanInputWorkspaceExpanded : styles.humanInputWorkspaceCollapsed}
      testID="opengeni-human-input-workspace"
    >
      <Pressable
        accessibilityLabel={identityLabel}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.humanInputDisclosure,
          { backgroundColor: pressed ? theme.colors.elevated : "transparent" },
        ]}
      >
        <Text style={[styles.disclosureChevron, { color: theme.colors.mutedText }]}>
          {expanded ? "⌄" : "›"}
        </Text>
        <LabelText style={[styles.humanInputDisclosureTitle, { color: theme.colors.text }]}>
          {labels.questionsTitle}
        </LabelText>
        {!expanded && preview ? (
          <Text
            numberOfLines={1}
            style={[styles.disclosurePreview, { color: theme.colors.mutedText }]}
          >
            {preview}
          </Text>
        ) : null}
      </Pressable>
      {expanded ? (
        <ScrollView
          contentContainerStyle={styles.humanInputWorkspaceBody}
          keyboardShouldPersistTaps="handled"
          style={styles.humanInputWorkspaceScroll}
        >
          {requests.map((request) => (
            <HumanInputCard
              key={request.id}
              labels={labels}
              onRespond={(response) => onRespond(request.id, response)}
              request={request}
              responding={respondingRequestId === request.id}
              theme={theme}
            />
          ))}
        </ScrollView>
      ) : null}
    </View>
  );
}

function HumanInputCard({
  labels,
  onRespond,
  request,
  responding,
  theme,
}: {
  labels: OpenGeniNativeLabels;
  onRespond: (
    response: { outcome: "answered"; answers: HumanInputAnswer[] } | { outcome: "skipped" },
  ) => void;
  request: SessionHumanInputRequest;
  responding: boolean;
  theme: OpenGeniNativeTheme;
}) {
  const [drafts, setDrafts] = useState<Record<string, NativeHumanInputDraft>>({});
  const projection = validateHumanInputAnswers(request.questions, drafts);

  const update = (
    questionId: string,
    updater: (current: NativeHumanInputDraft) => NativeHumanInputDraft,
  ) => {
    setDrafts((current) => ({
      ...current,
      [questionId]: updater(current[questionId] ?? emptyHumanInputDraft()),
    }));
  };

  return (
    <View style={styles.actionGroup}>
      <View
        style={[
          styles.actionCard,
          { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
        ]}
      >
        {request.questions.map((question) => (
          <QuestionField
            draft={drafts[question.id]}
            key={question.id}
            labels={labels}
            onChange={(next) => update(question.id, () => next)}
            question={question}
            theme={theme}
          />
        ))}
        <View style={styles.buttonRow}>
          {request.allowSkip ? (
            <ActionButton
              label={labels.skip}
              onPress={() => onRespond({ outcome: "skipped" })}
              theme={theme}
              variant="quiet"
              disabled={responding}
            />
          ) : null}
          <ActionButton
            label={labels.submitAnswers}
            onPress={() => onRespond({ outcome: "answered", answers: projection.answers })}
            theme={theme}
            disabled={!projection.valid || responding}
          />
        </View>
      </View>
    </View>
  );
}

function QuestionField({
  draft,
  labels,
  onChange,
  question,
  theme,
}: {
  draft: NativeHumanInputDraft | undefined;
  labels: OpenGeniNativeLabels;
  onChange: (draft: NativeHumanInputDraft) => void;
  question: HumanInputQuestion;
  theme: OpenGeniNativeTheme;
}) {
  const current = draft ?? emptyHumanInputDraft();
  const values = current.values;
  const toggle = (id: string) => {
    const next =
      question.kind === "single_select"
        ? [id]
        : values.includes(id)
          ? values.filter((value) => value !== id)
          : [...values, id];
    onChange({
      ...current,
      values: next,
      ...(question.kind === "single_select" ? { otherSelected: false } : {}),
    });
  };

  return (
    <View style={styles.question}>
      <Text style={[styles.cardTitle, { color: theme.colors.text }]}>
        {question.label ?? question.prompt}
        {question.required ? ` · ${labels.required}` : ""}
      </Text>
      {question.label ? (
        <Text style={[styles.secondaryText, { color: theme.colors.secondaryText }]}>
          {question.prompt}
        </Text>
      ) : null}
      {question.helpText ? (
        <Text style={[styles.helpText, { color: theme.colors.mutedText }]}>
          {question.helpText}
        </Text>
      ) : null}
      {question.kind === "text" ? (
        <TextInput
          accessibilityLabel={question.label ?? question.prompt}
          multiline
          onChangeText={(text) => onChange({ ...current, values: text ? [text] : [] })}
          style={[
            styles.questionInput,
            {
              backgroundColor: theme.colors.background,
              borderColor: theme.colors.border,
              color: theme.colors.text,
            },
          ]}
          value={values[0] ?? ""}
        />
      ) : (
        <View style={styles.optionList}>
          {question.options.map((option) => {
            const selected = values.includes(option.id);
            return (
              <Pressable
                accessibilityRole={question.kind === "single_select" ? "radio" : "checkbox"}
                accessibilityState={{ checked: selected }}
                key={option.id}
                onPress={() => toggle(option.id)}
                style={[
                  styles.option,
                  {
                    backgroundColor: selected ? theme.colors.elevated : theme.colors.background,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.optionLabel, { color: theme.colors.text }]}>
                  {option.label}
                </Text>
                {option.description ? (
                  <Text style={[styles.helpText, { color: theme.colors.secondaryText }]}>
                    {option.description}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>
      )}
      {question.kind !== "text" && question.allowOther ? (
        <View
          style={[
            styles.option,
            {
              backgroundColor: current.otherSelected
                ? theme.colors.elevated
                : theme.colors.background,
              borderColor: current.otherSelected ? theme.colors.accent : theme.colors.border,
            },
          ]}
        >
          <Pressable
            accessibilityRole={question.kind === "single_select" ? "radio" : "checkbox"}
            accessibilityState={{ checked: current.otherSelected }}
            onPress={() =>
              onChange({
                ...current,
                otherSelected: !current.otherSelected,
                ...(question.kind === "single_select" && !current.otherSelected
                  ? { values: [] }
                  : {}),
              })
            }
            style={styles.otherOptionToggle}
          >
            <Text style={[styles.optionLabel, { color: theme.colors.text }]}>{labels.other}</Text>
          </Pressable>
          <TextInput
            accessibilityLabel={labels.other}
            editable={current.otherSelected}
            onChangeText={(other) => onChange({ ...current, other })}
            placeholder={labels.other}
            placeholderTextColor={theme.colors.mutedText}
            style={[
              styles.otherInput,
              {
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.border,
                color: theme.colors.text,
                opacity: current.otherSelected ? 1 : 0.5,
              },
            ]}
            value={current.other}
          />
        </View>
      ) : null}
    </View>
  );
}
