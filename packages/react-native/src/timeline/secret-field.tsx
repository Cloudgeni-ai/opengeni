import type {
  HumanInputNewSecretsVault,
  HumanInputQuestion,
  HumanInputSecretSaveTo,
} from "@opengeni/sdk";
import {
  secretNewVaultFor,
  secretSaveToChange,
  secretWebsiteHost,
} from "@opengeni/react/timeline-model";
import { useEffect, useRef, useState, type ComponentRef, type RefObject } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import { Button } from "./controls";
import { Icon } from "./icon";
import { Selector } from "./selector";
import {
  secretCanGenerate,
  secretInputTraits,
  secretPatternMismatch,
  secretSaveToChoice,
  secretUsernameTraits,
  type SecretDraft,
  type SecretFieldMessages,
  type SecretInputTraits,
} from "./secret-field-model";
import { useInlineInputFocus } from "./inline-input-focus";
import { fontStyle, useNativeTimelineTheme, useTextFieldSelectionColors } from "./theme";
import { touchTargetSlop } from "./touch-target";

/* ----------------------------------------------------------------------------
   The secret question's controls: the site it is for, optional username, a
   secure value field (show / hide, OS keyboard traits from the spec),
   Generate, the soft looksLike / pattern hints, and Save to (the choices this
   person may write, the agent's request preselected). The value never enters
   React state: the input is uncontrolled and each change goes to the form's ref.
   -------------------------------------------------------------------------- */

export interface SecretQuestionFieldProps {
  question: HumanInputQuestion;
  draft: SecretDraft;
  onDraft: (next: (draft: SecretDraft) => SecretDraft) => void;
  /** Receives every keystroke; the form keeps it in a ref, not state. */
  onValue: (value: string) => void;
  /** The form calls this to empty the field after a successful submit. */
  registerClear: (clear: (() => void) | null) => void;
  messages: SecretFieldMessages;
  /** Save to targets this person may write (the request's `secretSaveTargets`). */
  allowedSaveTo?: readonly HumanInputSecretSaveTo[] | undefined;
  /** The connected vault this person chose for new secrets (the request's `newSecretsVault`). */
  newSecretsVault?: HumanInputNewSecretsVault | undefined;
  error?: string | undefined;
  disabled: boolean;
}

export function SecretQuestionField({
  question,
  draft,
  onDraft,
  onValue,
  registerClear,
  messages,
  allowedSaveTo,
  newSecretsVault,
  error,
  disabled,
}: SecretQuestionFieldProps) {
  const theme = useNativeTimelineTheme();
  const textFieldColors = useTextFieldSelectionColors();
  const c = theme.colors;
  const spec = question.secret;
  const traits = secretInputTraits(spec);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [revealed, setRevealed] = useState(false);
  const [mismatch, setMismatch] = useState(false);
  const saveToChoice = secretSaveToChoice(spec, allowedSaveTo);
  // Saving anywhere but where the agent asked is always said on the card.
  const saveToChanged = secretSaveToChange(saveToChoice, draft.saveTo);
  const defaultSaveTo = spec?.saveTo ?? "user";
  const newVault = secretNewVaultFor(newSecretsVault, question.id, draft.saveTo);
  const newVaultProblem = newVault?.problem ? { ...newVault, problem: newVault.problem } : null;
  const descriptionOf = (option: HumanInputSecretSaveTo) => {
    const vault = secretNewVaultFor(newSecretsVault, question.id, option);
    return vault ? messages.newVaultDescription(vault.name) : messages.saveToDescription[option];
  };
  const site = spec ? secretWebsiteHost(spec) : null;

  useEffect(() => {
    registerClear(() => {
      input.current?.clear();
      setMismatch(false);
      setRevealed(false);
    });
    return () => registerClear(null);
  }, [registerClear]);

  const change = (text: string) => {
    onValue(text);
    const next = secretPatternMismatch(spec?.pattern, text);
    setMismatch((current) => (current === next ? current : next));
  };
  const generate = () => {
    input.current?.clear();
    onValue("");
    setMismatch(false);
    setRevealed(false);
    onDraft((current) => ({ ...current, generate: true }));
  };
  const undo = () => onDraft((current) => ({ ...current, generate: false }));

  const label = { ...fontStyle(theme, 500), fontSize: theme.size.sm, lineHeight: 18, color: c.fg };
  const note = { ...fontStyle(theme), fontSize: theme.size.xs, lineHeight: 16 };
  const frame = {
    minHeight: 44,
    borderRadius: theme.radius.sm,
    borderWidth: 1,
    borderColor: c.border,
    backgroundColor: c["surface-1"],
  };
  const valueFrame = { ...frame, borderColor: error ? c["status-failed"] : c.border };
  const text = { ...fontStyle(theme), fontSize: theme.size.sm, color: c.fg };

  return (
    <View style={{ gap: 10 }}>
      {site ? (
        <View
          testID={`secret-site-${question.id}`}
          style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}
        >
          <View style={{ paddingTop: 2 }}>
            <Icon scaleWithText name="globe" size={14} color={c["fg-muted"]} />
          </View>
          <Text style={{ ...label, flex: 1 }}>
            {messages.forSite(site, (spec?.itemType ?? "login") === "login")}
          </Text>
        </View>
      ) : null}
      {spec?.username ? (
        <View style={{ gap: 6 }}>
          <Text style={label}>{spec.username.prompt}</Text>
          <TextInput
            {...textFieldColors}
            {...secretUsernameTraits}
            accessibilityLabel={spec.username.prompt}
            editable={!disabled}
            value={draft.username}
            onChangeText={(username) => onDraft((current) => ({ ...current, username }))}
            returnKeyType="next"
            onSubmitEditing={() => input.current?.focus()}
            placeholderTextColor={c["fg-subtle"]}
            style={{ ...frame, ...text, paddingHorizontal: 10 }}
          />
        </View>
      ) : null}

      {draft.generate ? (
        <View
          style={{
            ...valueFrame,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingLeft: 10,
            paddingRight: 4,
          }}
        >
          <Icon scaleWithText name="sparkles" size={14} color={c.accent} />
          <Text accessibilityLiveRegion="polite" style={{ ...text, flex: 1 }}>
            {messages.generated}
          </Text>
          <Button label={messages.undo} variant="ghost" disabled={disabled} onPress={undo} />
        </View>
      ) : (
        <SecureValueInput
          inputRef={input}
          testID={`secret-input-${question.id}`}
          accessibilityLabel={question.label ?? question.prompt}
          accessibilityHint={spec?.looksLike ? messages.looksLike(spec.looksLike) : undefined}
          editable={!disabled}
          traits={traits}
          placeholder={messages.placeholder[traits.mode]}
          onChangeText={change}
          invalid={Boolean(error)}
          revealed={revealed}
          onRevealedChange={setRevealed}
          showLabel={messages.show}
          hideLabel={messages.hide}
        />
      )}

      {error ? (
        <Text accessibilityRole="alert" style={{ ...note, color: c["status-failed"] }}>
          {error}
        </Text>
      ) : null}

      {spec?.looksLike || mismatch || (secretCanGenerate(spec) && !draft.generate) ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View style={{ flex: 1, gap: 2 }}>
            {spec?.looksLike && !draft.generate ? (
              <Text style={{ ...note, color: c["fg-subtle"] }}>
                {messages.looksLike(spec.looksLike)}
              </Text>
            ) : null}
            {mismatch && !draft.generate ? (
              <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
                <View style={{ paddingTop: 1 }}>
                  <Icon scaleWithText name="triangle-alert" size={12} color={c["status-waiting"]} />
                </View>
                <Text style={{ ...note, flex: 1, color: c["status-waiting"] }}>
                  {messages.patternWarning}
                </Text>
              </View>
            ) : null}
          </View>
          {secretCanGenerate(spec) && !draft.generate ? (
            <Button
              icon="sparkles"
              label={messages.generate}
              size="form"
              disabled={disabled}
              onPress={generate}
            />
          ) : null}
        </View>
      ) : null}

      <View style={{ gap: 2 }}>
        <Text style={label}>{messages.saveTo}</Text>
        {saveToChoice.options.length === 1 ? (
          <Text style={{ ...note, color: c["fg-muted"] }}>
            {messages.saveToOption[saveToChoice.options[0]!]} ·{" "}
            {descriptionOf(saveToChoice.options[0]!)}
          </Text>
        ) : (
          <View accessibilityRole="radiogroup" accessibilityLabel={messages.saveTo}>
            {saveToChoice.options.map((option: HumanInputSecretSaveTo) => {
              const selected = draft.saveTo === option;
              const requested = option === saveToChoice.requested && !saveToChoice.downgraded;
              return (
                <Pressable
                  key={option}
                  testID={`secret-save-to-${option}`}
                  accessibilityRole="radio"
                  accessibilityLabel={
                    requested
                      ? `${messages.saveToOption[option]}, ${messages.saveToRequested}`
                      : messages.saveToOption[option]
                  }
                  accessibilityHint={descriptionOf(option)}
                  accessibilityState={{ checked: selected, disabled }}
                  disabled={disabled}
                  onPress={() => onDraft((current) => ({ ...current, saveTo: option }))}
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 10,
                    minHeight: 44,
                    paddingVertical: 6,
                  }}
                >
                  <View style={{ paddingTop: 1 }}>
                    <Selector multi={false} selected={selected} />
                  </View>
                  <View style={{ flex: 1, gap: 1 }}>
                    <Text style={label}>
                      {messages.saveToOption[option]}
                      {requested ? (
                        <Text style={{ ...note, color: c.accent }}>
                          {"  "}
                          {messages.saveToRequested}
                        </Text>
                      ) : null}
                    </Text>
                    <Text style={{ ...note, color: c["fg-subtle"] }}>{descriptionOf(option)}</Text>
                  </View>
                </Pressable>
              );
            })}
          </View>
        )}
        {newVaultProblem ? (
          <View
            testID="secret-new-vault-problem"
            style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingTop: 2 }}
          >
            <View style={{ paddingTop: 1 }}>
              <Icon scaleWithText name="triangle-alert" size={12} color={c["status-waiting"]} />
            </View>
            <Text style={{ ...note, flex: 1, color: c.fg }}>
              {messages.newVaultProblem(newVaultProblem)}
            </Text>
          </View>
        ) : null}
        {saveToChanged ? (
          <View
            testID="secret-save-to-changed"
            style={{ flexDirection: "row", alignItems: "flex-start", gap: 6, paddingTop: 2 }}
          >
            <View style={{ paddingTop: 1 }}>
              <Icon scaleWithText name="triangle-alert" size={12} color={c["status-waiting"]} />
            </View>
            <Text style={{ ...note, flex: 1, color: c.fg }}>
              {messages.saveToChanged(saveToChanged)}
            </Text>
          </View>
        ) : null}
        {spec?.vault && !newVault && draft.saveTo === defaultSaveTo ? (
          <Text style={{ ...note, color: c["fg-subtle"] }}>{messages.vaultHint(spec.vault)}</Text>
        ) : null}
      </View>
    </View>
  );
}

export interface SecureValueInputProps {
  inputRef?: RefObject<ComponentRef<typeof TextInput> | null> | undefined;
  testID?: string | undefined;
  accessibilityLabel: string;
  accessibilityHint?: string | undefined;
  editable: boolean;
  traits: SecretInputTraits;
  placeholder: string;
  /** Receives every keystroke; keep it in a ref, never in React state. */
  onChangeText: (value: string) => void;
  onSubmitEditing?: (() => void) | undefined;
  returnKeyType?: "done" | "next" | undefined;
  invalid?: boolean | undefined;
  revealed: boolean;
  onRevealedChange: (revealed: boolean) => void;
  showLabel: string;
  hideLabel: string;
}

/**
 * The secure value field: a lock, an uncontrolled `TextInput` with the
 * platform's secure entry and autofill traits, and a show / hide toggle. The
 * value never enters React state. Secret questions and in-chat key setup share it.
 */
export function SecureValueInput({
  inputRef,
  testID,
  accessibilityLabel,
  accessibilityHint,
  editable,
  traits,
  placeholder,
  onChangeText,
  onSubmitEditing,
  returnKeyType = "done",
  invalid,
  revealed,
  onRevealedChange,
  showLabel,
  hideLabel,
}: SecureValueInputProps) {
  const theme = useNativeTimelineTheme();
  const textFieldColors = useTextFieldSelectionColors();
  const c = theme.colors;
  // In a timeline card the conversation keeps this field above the keyboard.
  const frame = useRef<ComponentRef<typeof View>>(null);
  const focus = useInlineInputFocus(() => frame.current);
  return (
    <View
      ref={frame}
      style={{
        minHeight: 44,
        borderRadius: theme.radius.sm,
        borderWidth: 1,
        borderColor: invalid ? c["status-failed"] : c.border,
        backgroundColor: c["surface-1"],
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: 10,
      }}
    >
      <Icon scaleWithText name="lock" size={14} color={c["fg-subtle"]} />
      <TextInput
        {...textFieldColors}
        ref={inputRef}
        testID={testID}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
        editable={editable}
        secureTextEntry={!revealed}
        textContentType={traits.textContentType}
        autoComplete={traits.autoComplete}
        importantForAutofill={traits.importantForAutofill}
        keyboardType={traits.keyboardType}
        passwordRules={traits.passwordRules}
        autoCorrect={traits.autoCorrect}
        autoCapitalize={traits.autoCapitalize}
        spellCheck={traits.spellCheck}
        returnKeyType={returnKeyType}
        onSubmitEditing={onSubmitEditing}
        onChangeText={onChangeText}
        onFocus={focus.onFocus}
        onBlur={focus.onBlur}
        placeholder={placeholder}
        placeholderTextColor={c["fg-subtle"]}
        style={{
          ...fontStyle(theme),
          fontSize: theme.size.sm,
          color: c.fg,
          flex: 1,
          minHeight: 42,
          paddingHorizontal: 8,
        }}
      />
      <Pressable
        hitSlop={touchTargetSlop(44, 42)}
        accessibilityRole="button"
        accessibilityLabel={revealed ? hideLabel : showLabel}
        accessibilityState={{ disabled: !editable }}
        disabled={!editable}
        onPress={() => onRevealedChange(!revealed)}
        style={({ pressed }) => ({
          width: 44,
          height: 42,
          alignItems: "center",
          justifyContent: "center",
          opacity: pressed ? 0.6 : 1,
        })}
      >
        <Icon name={revealed ? "eye-off" : "eye"} size={16} color={c["fg-muted"]} />
      </Pressable>
    </View>
  );
}
