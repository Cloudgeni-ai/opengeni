import {
  REVIEW_CLAMP_LINES,
  type ToolReviewEdit,
  type ToolReviewEmailField,
  editedToolReview,
  fitsBesideLabel,
  reviewConsequenceIcon,
  reviewFacts,
  reviewFieldLines,
  toolReviewEmailHeader,
  toolReviewEmailLabel,
  toolReviewPartsText,
  toolReviewProblemField,
  toolReviewProblemText,
} from "@opengeni/react/approval-review-model";
import { useOpenGeniText } from "@opengeni/react/messages";
import type { ToolActionReview } from "@opengeni/sdk";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Text, TextInput, type TextStyle, useWindowDimensions, View } from "react-native";
import { ClampedText, DecisionLink } from "../decision-card";
import { useDecisionFrame } from "../decision-frame";
import { Icon } from "../icon";
import { LabelText } from "../label-text";
import { withAlpha } from "../primitives";
import {
  fontStyle,
  useNativeTimelineTheme,
  useTextFieldSelectionColors,
  useTextLayoutKey,
} from "../theme";
import { RevealedMessage, useCaretInView } from "./caret-in-view";
import { CONSEQUENCE_ICONS, SAMPLE_ICONS } from "./strip-parts";

function useReviewText() {
  const theme = useNativeTimelineTheme();
  const framed = useDecisionFrame() !== null;
  return {
    framed,
    theme,
    c: theme.colors,
    small: { ...fontStyle(theme), fontSize: theme.size.sm, lineHeight: 18 },
    body: { ...fontStyle(theme), fontSize: theme.size.base, lineHeight: framed ? 22 : 20 },
  };
}

/** The space a field keeps around its text. */
const FIELD_PADDING = 11;

/** One field of the email, as tall as its text: the card's own scrolling is the only one. */
function NativeEmailField({
  field,
  label,
  edit,
  disabled,
  problem,
  inputRef,
}: {
  field: ToolReviewEmailField;
  label: string;
  edit: ToolReviewEdit;
  disabled: boolean;
  problem: string | null;
  inputRef: (node: { focus(): void } | null) => void;
}) {
  const { theme, c, small } = useReviewText();
  const textFieldColors = useTextFieldSelectionColors();
  const text = field === "subject" || field === "body";
  /** A card's draft goes to someone the agent named in its own words. */
  const words = text || edit.plain;
  const value = text ? toolReviewPartsText(edit.draft[field]) : edit.draft[field];
  const { mirror, ...caret } = useCaretInView(value);
  const style: TextStyle = {
    ...fontStyle(theme),
    fontSize: theme.size.base,
    minHeight: field === "body" ? 128 : 44,
    paddingHorizontal: 12,
    paddingTop: FIELD_PADDING,
    paddingBottom: FIELD_PADDING,
    borderWidth: 1,
  };
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ ...small, color: c["fg-muted"] }}>{label}</Text>
      <View>
        <TextInput
          {...textFieldColors}
          {...caret}
          ref={inputRef}
          accessibilityLabel={label}
          testID={`og-review-edit-${field}`}
          editable={!disabled}
          value={value}
          onChangeText={(next) =>
            edit.set(field, field === "body" ? next : next.replace(/[\r\n]+/gu, words ? " " : ", "))
          }
          multiline
          scrollEnabled={false}
          submitBehavior={field === "body" ? "newline" : "blurAndSubmit"}
          returnKeyType={field === "body" ? "default" : "done"}
          autoCapitalize={words ? "sentences" : "none"}
          autoCorrect={words}
          {...(words ? {} : { spellCheck: false })}
          keyboardType={words ? "default" : "email-address"}
          style={{
            ...style,
            color: c.fg,
            borderRadius: theme.radius.md,
            borderColor: problem ? c["status-failed"] : c.border,
            backgroundColor: c["surface-1"],
            textAlignVertical: "top",
          }}
        />
        {mirror(style, { height: theme.size.base * 1.4, below: FIELD_PADDING })}
      </View>
      {problem ? (
        <RevealedMessage>
          <Text accessibilityRole="alert" style={{ ...small, color: c["status-failed"] }}>
            {problem}
          </Text>
        </RevealedMessage>
      ) : null}
    </View>
  );
}

/** The email's own fields, or those of a card's draft, in the order a mail app has them. */
export function NativeEmailEditor({
  review,
  edit,
  disabled,
}: {
  review: ToolActionReview;
  edit: ToolReviewEdit;
  disabled: boolean;
}) {
  const t = useOpenGeniText();
  const { c, small, body } = useReviewText();
  const inputs = useRef<Partial<Record<ToolReviewEmailField, { focus(): void } | null>>>({});
  const [copies, setCopies] = useState(false);
  const showCopies = copies || edit.draft.cc.trim() !== "" || edit.draft.bcc.trim() !== "";
  const problemField = edit.problem ? toolReviewProblemField(edit.problem) : null;
  useEffect(() => {
    if (problemField) inputs.current[problemField]?.focus();
  }, [edit.problem, problemField]);
  const row = (field: ToolReviewEmailField) => (
    <NativeEmailField
      key={field}
      field={field}
      label={toolReviewEmailLabel(t, review, field)}
      edit={edit}
      disabled={disabled}
      problem={
        edit.problem && problemField === field ? toolReviewProblemText(t, edit.problem) : null
      }
      inputRef={(node) => {
        inputs.current[field] = node;
      }}
    />
  );
  return (
    <View testID="og-review-editor" style={{ gap: 12 }}>
      {toolReviewEmailHeader(review).map((entry) => (
        <View key={entry.path} style={{ gap: 1 }}>
          <Text style={{ ...small, color: c["fg-muted"] }}>{entry.label}</Text>
          <Text style={{ ...body, color: c.fg }}>{entry.preview}</Text>
        </View>
      ))}
      {edit.fields.includes("to") ? row("to") : null}
      {!edit.fields.includes("cc") ? null : showCopies ? (
        <>
          {row("cc")}
          {row("bcc")}
        </>
      ) : (
        <View style={{ flexDirection: "row", marginTop: -8 }}>
          <DecisionLink
            label={t("toolActionReview.edit.addCcBcc")}
            disabled={disabled}
            onPress={() => setCopies(true)}
          />
        </View>
      )}
      {edit.fields.includes("subject") ? row("subject") : null}
      {row("body")}
      {edit.references.length > 0 ? (
        <Text style={{ ...small, color: c["fg-muted"] }}>
          {t("toolActionReview.edit.keepsReference")} {[...new Set(edit.references)].join(", ")}
        </Text>
      ) : null}
    </View>
  );
}

/** What the person's version means for what goes out, and the way back. */
export function NativeEditNotes({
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
  const { theme, c, small, body } = useReviewText();
  if (edit.earlier)
    return (
      <View
        testID="og-review-earlier"
        style={{
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: theme.radius.md,
          backgroundColor: withAlpha(c.fg, 0.035),
        }}
      >
        <Text accessibilityRole="alert" style={{ ...body, color: c.fg }}>
          {t(edit.plain ? "decisionCards.draftEarlier" : "toolActionReview.edit.earlier")}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 16 }}>
          <DecisionLink
            label={t("toolActionReview.edit.useMine")}
            disabled={disabled}
            onPress={edit.earlier.use}
          />
          <DecisionLink
            label={t("toolActionReview.edit.dismiss")}
            disabled={disabled}
            onPress={edit.earlier.dismiss}
          />
        </View>
      </View>
    );
  if (edit.changed.length === 0) return null;
  const warning = (text: string) => (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
      <View style={{ paddingTop: 2 }}>
        <Icon scaleWithText name="circle-alert" size={14} color={c["status-waiting"]} />
      </View>
      <Text style={{ ...small, flex: 1, color: c.fg }}>{text}</Text>
    </View>
  );
  return (
    <View testID="og-review-edited" style={{ gap: 4 }}>
      <Text style={{ ...small, color: c["fg-muted"] }}>
        {t(
          !edit.plain
            ? "toolActionReview.edit.changed"
            : choices
              ? "decisionCards.draftChangedChoices"
              : "decisionCards.draftChanged",
        )}
      </Text>
      {edit.losesFormatting ? warning(t("toolActionReview.edit.losesFormatting")) : null}
      {edit.plainReference ? warning(t("toolActionReview.edit.plainReference")) : null}
      <View style={{ flexDirection: "row" }}>
        <DecisionLink
          label={t("toolActionReview.edit.undo")}
          disabled={disabled}
          onPress={edit.undo}
        />
      </View>
    </View>
  );
}

/** A phone narrower than this breaks an address beside its label. */
const ROOM_BESIDE_LABEL = 360;

/** A value under its label, or beside it when both are short and there is room. */
function Field(props: { label: ReactNode; beside: boolean; children: ReactNode }) {
  if (!props.beside) {
    return (
      <View style={{ gap: 1 }}>
        {props.label}
        {props.children}
      </View>
    );
  }
  return (
    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 12 }}>
      <View style={{ width: 82 }}>{props.label}</View>
      <View style={{ flex: 1 }}>{props.children}</View>
    </View>
  );
}

/**
 * Everything of a review between its title and its buttons, with the fields to
 * edit it in while the person does. No frame and no scrolling of its own.
 */
export function NativeReviewContent({
  review: saved,
  edit,
  busy,
  canApprove,
  actionable = true,
}: {
  review: ToolActionReview;
  edit: ToolReviewEdit | null;
  busy: boolean;
  canApprove: boolean;
  /** Whether it still waits for an answer; one already decided has nothing to decline. */
  actionable?: boolean | undefined;
}) {
  const t = useOpenGeniText();
  const { framed, theme, c, small, body } = useReviewText();
  const largest = useTextLayoutKey() === "accessibility";
  const roomBeside = useWindowDimensions().width >= ROOM_BESIDE_LABEL && !largest;
  const { review, parts } = editedToolReview(t, saved, edit);
  const facts = reviewFacts(review);
  const consequence = review.consequence?.trim() || undefined;
  const consequenceIcon = reviewConsequenceIcon(review);
  const clamp = (text: string, style: TextStyle, lines = REVIEW_CLAMP_LINES) => (
    <ClampedText
      text={text}
      lines={lines}
      style={style}
      showAll={t("toolActionReview.showAll")}
      showLess={t("toolActionReview.showLess")}
    />
  );
  return (
    <>
      {canApprove && review.approvedBy === "you" ? (
        <Text style={{ ...body, color: c.fg }}>{t("toolActionReview.onlyYouCanApprove")}</Text>
      ) : null}
      {edit ? <NativeEditNotes edit={edit} disabled={busy} /> : null}
      {edit?.editing ? <NativeEmailEditor review={saved} edit={edit} disabled={busy} /> : null}
      {facts.samples.length > 0 ? (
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
                    name={sample.unread ? "circle-alert" : SAMPLE_ICONS[facts.sampleIcon]}
                    size={16}
                    color={sample.unread ? c["status-waiting"] : c["fg-muted"]}
                  />
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <LabelText lines={2} style={{ ...fontStyle(theme, 500), ...body, color: c.fg }}>
                    {sample.title}
                  </LabelText>
                  {/* Never cut: a sender's address stands with the name, which could be anyone's. */}
                  {sample.subtitle ? (
                    <Text style={{ ...small, color: c["fg-muted"] }}>{sample.subtitle}</Text>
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
      {consequence ? (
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
      {facts.effects.length > 0 ? (
        <View accessibilityLabel={t("toolActionReview.alsoChanges")} style={{ gap: 2 }}>
          {facts.effects.map((effect) => (
            <Text key={effect} style={{ ...body, color: c.fg }}>
              {"\u2022 "}
              {effect}
            </Text>
          ))}
        </View>
      ) : null}
      {facts.shown.length > 0 ? (
        <View style={{ gap: 12 }}>
          {facts.shown.map((field) => (
            <Field
              key={field.path}
              beside={framed && roomBeside && fitsBesideLabel(field)}
              label={<Text style={{ ...small, color: c["fg-muted"] }}>{field.label}</Text>}
            >
              {/* A long value shows its first lines, the rest one tap away. */}
              {field.protected ? (
                <Text style={{ ...body, color: c["fg-muted"] }}>
                  {t("toolActionReview.hidden")}
                </Text>
              ) : (
                clamp(
                  parts[field.path] ? toolReviewPartsText(parts[field.path]!) : field.preview,
                  { ...body, color: c.fg },
                  reviewFieldLines(field),
                )
              )}
            </Field>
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
      {actionable && !canApprove ? (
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
    </>
  );
}
