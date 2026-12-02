import type {
  GeneratePasswordSpec,
  HumanInputQuestion,
  HumanInputSecretSaveTo,
  HumanInputSecretSpec,
} from "@opengeni/sdk";
import { EyeIcon, EyeOffIcon, GlobeIcon, TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  resolveSecretSaveTo,
  SECRET_AUTOFILL_OPT_OUT,
  secretAutocomplete,
  secretCanGenerate,
  secretConcealed,
  secretFieldLabel,
  secretInputMode,
  secretPatternMismatch,
  secretSaveToChange,
  secretUsernameLabel,
  secretVaultForTarget,
  secretWebsiteHost,
  type HumanInputFormMessages,
  type SecretFieldReading,
} from "../human-input-model";
import { cn } from "../lib/cn";
import { useSecretsUi } from "../secrets-ui";
import { useOpenGeniText } from "../messages/runtime";
import { ChoiceIndicator, choiceRowClass } from "./choice-row";

/** Read and clear one secret field at submit time; the value never enters React state. */
export type SecretFieldHandle = {
  read: () => SecretFieldReading;
  clear: () => void;
  focus: () => void;
};

const INPUT_CLASS =
  "h-10 w-full min-w-0 rounded-og-md border border-og-border bg-og-surface-1 px-3 text-og-sm text-og-fg outline-hidden placeholder:text-og-fg-subtle focus:border-og-accent disabled:opacity-50 pointer-coarse:h-11";

export type SecretQuestionFieldProps = {
  question: HumanInputQuestion & { secret: HumanInputSecretSpec };
  fieldId: string;
  messages: HumanInputFormMessages;
  autoFocus: boolean;
  /** Save to targets this person may write. Defaults to all three. */
  allowedSaveTo?: readonly HumanInputSecretSaveTo[] | undefined;
  error?: string | undefined;
  /** Question prompt chrome rendered by the form (multi-question cards). */
  describedBy?: string | undefined;
  register: (handle: SecretFieldHandle | null) => void;
  /** The person changed the field: clears a stale validation error. */
  onEdited: () => void;
};

/**
 * The ask card's secret field: an uncontrolled password input (read through a
 * ref, so the value never reaches React state, props, logs or storage) with
 * show/hide, optional Generate, an optional username, soft `looksLike` /
 * `pattern` hints, and Save to.
 *
 * The card is a page of the app that shows it, not of the site the secret is
 * for, so a password manager would offer the app's own saved login. No field
 * asks for autofill: the value is "new-password" (browsers never fill a
 * stored password there), the username is "off" and not named like a
 * username, and every field carries the extensions' opt-outs. The card names
 * the site instead, so the person knows whose login to type or paste.
 */
export function SecretQuestionField({
  question,
  fieldId,
  messages,
  autoFocus,
  allowedSaveTo,
  error,
  describedBy,
  register,
  onEdited,
}: SecretQuestionFieldProps) {
  const t = useOpenGeniText();
  const spec = question.secret;
  const ui = useSecretsUi();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const usernameRef = useRef<HTMLInputElement | null>(null);
  const saveToChoice = resolveSecretSaveTo(spec, allowedSaveTo);
  const [chosenSaveTo, setSaveTo] = useState<HumanInputSecretSaveTo | null>(null);
  const saveTo =
    chosenSaveTo && saveToChoice.options.includes(chosenSaveTo)
      ? chosenSaveTo
      : saveToChoice.initial;
  const saveToRef = useRef(saveTo);
  saveToRef.current = saveTo;
  const [revealed, setRevealed] = useState(false);
  /** No client generator: the server generates, nothing is typed. */
  const [serverGenerate, setServerGenerate] = useState<GeneratePasswordSpec | null>(null);
  const serverGenerateRef = useRef(serverGenerate);
  serverGenerateRef.current = serverGenerate;
  const [patternMismatch, setPatternMismatch] = useState(false);
  const [touched, setTouched] = useState(false);

  const concealed = secretConcealed(spec);
  const canGenerate = secretCanGenerate(spec);
  const autoComplete = secretAutocomplete(spec);
  const inputMode = secretInputMode(spec);
  const label = secretFieldLabel(t, spec);
  const site = secretWebsiteHost(spec);
  const inputId = `${fieldId}-secret`;
  const usernameId = `${fieldId}-ident`;
  const saveToId = `${fieldId}-save-to`;
  const siteId = `${fieldId}-site`;
  const hintId = `${fieldId}-looks-like`;
  const warningId = `${fieldId}-pattern`;
  const errorId = `${fieldId}-error`;
  const vaultHintId = `${fieldId}-vault`;
  const saveToNoteId = `${fieldId}-save-to-note`;
  const vault = secretVaultForTarget(spec, saveTo);
  // Saving anywhere but where the agent asked is always said on the card.
  const saveToChanged = secretSaveToChange(saveToChoice, saveTo);
  const showWarning = patternMismatch && touched && !serverGenerate;
  const saveToNote = saveToChanged ? (
    <p
      id={saveToNoteId}
      data-secret-save-to-changed={saveToChanged.reason}
      className="m-0 flex items-start gap-1.5 text-og-xs text-og-fg"
    >
      <TriangleAlertIcon
        aria-hidden="true"
        className="mt-px size-3.5 shrink-0 text-og-status-running"
      />
      <span>
        {saveToChanged.reason === "unavailable"
          ? messages.secretSaveToDowngraded(saveToChanged.requested, saveToChanged.actual)
          : messages.secretSaveToChanged(saveToChanged.requested, saveToChanged.actual)}
      </span>
    </p>
  ) : null;

  // A callback ref clears an input as it leaves the DOM (unmount, or the
  // server-generate swap), so the browser never keeps a detached value.
  const attachInput = useCallback((node: HTMLInputElement | null) => {
    if (!node && inputRef.current) inputRef.current.value = "";
    inputRef.current = node;
  }, []);

  const checkPattern = useCallback(() => {
    setPatternMismatch(secretPatternMismatch(spec.pattern, inputRef.current?.value ?? ""));
  }, [spec.pattern]);

  useEffect(() => {
    register({
      read: () => ({
        value: serverGenerateRef.current ? null : inputRef.current?.value || null,
        generate: serverGenerateRef.current,
        username: usernameRef.current?.value ?? null,
        saveTo: saveToRef.current,
      }),
      clear: () => {
        if (inputRef.current) inputRef.current.value = "";
        setRevealed(false);
        setPatternMismatch(false);
      },
      focus: () => (inputRef.current ?? usernameRef.current)?.focus({ preventScroll: true }),
    });
    return () => register(null);
  }, [register]);

  const generate = () => {
    onEdited();
    if (ui) {
      const input = inputRef.current;
      if (!input) return;
      try {
        input.value = ui.generatePassword(spec.generate ?? undefined);
        setRevealed(true);
        setTouched(true);
        checkPattern();
        return;
      } catch {
        // A spec the client generator rejects: let the server generate it.
      }
    }
    setServerGenerate(spec.generate ?? {});
    setRevealed(false);
  };

  const undoServerGenerate = () => {
    onEdited();
    setServerGenerate(null);
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
  };

  const inputDescribedBy =
    [
      describedBy,
      site ? siteId : null,
      spec.looksLike ? hintId : null,
      showWarning ? warningId : null,
      error ? errorId : null,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const focusUsername = autoFocus && Boolean(spec.username) && !spec.username?.value;
  const singleTarget = saveToChoice.options.length === 1;

  return (
    <div className="flex min-w-0 flex-col gap-3" data-secret-question={question.id}>
      {site ? (
        <p
          id={siteId}
          data-secret-site=""
          className="m-0 flex min-w-0 items-center gap-1.5 text-og-sm text-og-fg"
        >
          <GlobeIcon aria-hidden="true" className="size-3.5 shrink-0 text-og-fg-muted" />
          <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
            {messages.secretForSite(site, (spec.itemType ?? "login") === "login")}
          </span>
        </p>
      ) : null}
      {spec.username ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <label htmlFor={usernameId} className="text-og-sm font-medium text-og-fg">
            {secretUsernameLabel(t, spec.username.prompt)}
          </label>
          <input
            ref={usernameRef}
            id={usernameId}
            name={`ask-${question.id}-ident`}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            defaultValue={spec.username.value ?? ""}
            autoFocus={focusUsername}
            aria-describedby={site ? siteId : undefined}
            {...SECRET_AUTOFILL_OPT_OUT}
            className={INPUT_CLASS}
          />
        </div>
      ) : null}

      <div className="flex min-w-0 flex-col gap-1.5">
        <label
          htmlFor={serverGenerate ? undefined : inputId}
          className="text-og-sm font-medium text-og-fg"
        >
          {label}
        </label>
        {serverGenerate ? (
          <div
            className="flex min-h-10 items-center gap-2 rounded-og-md border border-dashed border-og-border px-3 text-og-sm text-og-fg pointer-coarse:min-h-11"
            data-secret-server-generate=""
          >
            <span role="status" className="min-w-0 flex-1">
              {messages.secretWillGenerate}
            </span>
            <button
              type="button"
              onClick={undoServerGenerate}
              className="og-link inline-flex min-h-10 shrink-0 items-center text-og-sm pointer-coarse:min-h-11"
            >
              {messages.secretUndo}
            </button>
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <input
                ref={attachInput}
                id={inputId}
                name={`secret-${question.id}`}
                type={concealed && !revealed ? "password" : "text"}
                autoComplete={autoComplete}
                inputMode={inputMode}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus={autoFocus && !focusUsername}
                aria-invalid={Boolean(error)}
                aria-describedby={inputDescribedBy}
                aria-required={question.required || undefined}
                {...SECRET_AUTOFILL_OPT_OUT}
                onInput={() => {
                  onEdited();
                  checkPattern();
                }}
                onBlur={() => {
                  setTouched(true);
                  checkPattern();
                }}
                className={cn(
                  INPUT_CLASS,
                  concealed && "pr-11 pointer-coarse:pr-12",
                  revealed && "font-og-mono",
                )}
              />
              {concealed ? (
                <button
                  type="button"
                  aria-pressed={revealed}
                  aria-label={revealed ? messages.secretHide : messages.secretShow}
                  aria-controls={inputId}
                  title={revealed ? messages.secretHide : messages.secretShow}
                  onClick={() => setRevealed((value) => !value)}
                  className="absolute inset-y-0 right-0 inline-flex w-10 items-center justify-center rounded-r-og-md text-og-fg-muted transition-colors hover:text-og-fg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-og-accent/55 pointer-coarse:w-11"
                >
                  {revealed ? (
                    <EyeOffIcon aria-hidden="true" className="size-4" />
                  ) : (
                    <EyeIcon aria-hidden="true" className="size-4" />
                  )}
                </button>
              ) : null}
            </div>
            {canGenerate ? (
              <button
                type="button"
                onClick={generate}
                className="inline-flex h-10 shrink-0 items-center rounded-og-md border border-og-border bg-og-surface-1 px-3 text-og-sm font-medium text-og-fg transition-colors hover:bg-og-hover disabled:opacity-50 pointer-coarse:h-11"
              >
                {messages.secretGenerate}
              </button>
            ) : null}
          </div>
        )}
        {spec.looksLike && !serverGenerate ? (
          <p id={hintId} className="text-og-xs text-og-fg-muted">
            {messages.secretLooksLike(spec.looksLike)}
          </p>
        ) : null}
        {showWarning ? (
          <p id={warningId} className="flex items-start gap-1.5 text-og-xs text-og-fg">
            <TriangleAlertIcon
              aria-hidden="true"
              className="mt-px size-3.5 shrink-0 text-og-status-running"
            />
            <span>{messages.secretPatternWarning(spec.looksLike ?? null)}</span>
          </p>
        ) : null}
        {error ? (
          <p id={errorId} role="alert" className="text-og-xs text-og-status-failed">
            {error}
          </p>
        ) : null}
      </div>

      {singleTarget && !vault ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="m-0 text-og-sm text-og-fg-muted">
            {messages.secretSaveTo}: {messages.secretSaveToOptions[saveTo]}
          </p>
          {saveToNote}
        </div>
      ) : (
        <fieldset
          id={saveToId}
          data-secret-save-to=""
          aria-describedby={
            [vault ? vaultHintId : null, saveToChanged ? saveToNoteId : null]
              .filter(Boolean)
              .join(" ") || undefined
          }
          className="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0"
        >
          <legend className="mb-1.5 p-0 text-og-sm font-medium text-og-fg">
            {messages.secretSaveTo}
          </legend>
          {saveToChoice.options.map((option) => {
            const checked = saveTo === option;
            const descriptionId = `${saveToId}-${option}`;
            const optionLabelId = `${saveToId}-${option}-label`;
            return (
              <label
                key={option}
                data-secret-save-to-option={option}
                className={cn(choiceRowClass(checked, true), "py-2.5")}
              >
                <input
                  type="radio"
                  name={saveToId}
                  value={option}
                  checked={checked}
                  onChange={(event) => {
                    if (event.target.checked) setSaveTo(option);
                  }}
                  autoComplete="off"
                  aria-labelledby={optionLabelId}
                  aria-describedby={descriptionId}
                  {...SECRET_AUTOFILL_OPT_OUT}
                  className="sr-only"
                />
                <ChoiceIndicator multiple={false} checked={checked} />
                <span className="min-w-0 flex-1">
                  <span
                    id={optionLabelId}
                    className="block text-og-sm font-medium leading-5 [overflow-wrap:anywhere]"
                  >
                    {messages.secretSaveToOptions[option]}
                    {option === saveToChoice.requested && !saveToChoice.downgraded ? (
                      <>
                        {" "}
                        <span
                          data-secret-save-to-requested=""
                          className="ml-1.5 inline-flex -translate-y-px items-center rounded-full bg-og-accent/12 px-2 align-middle text-og-xs font-medium leading-[1.125rem] text-og-accent"
                        >
                          {messages.secretSaveToRequested}
                        </span>
                      </>
                    ) : null}
                  </span>
                  <span
                    id={descriptionId}
                    className="mt-0.5 block text-og-xs leading-[1.125rem] text-og-fg-muted [overflow-wrap:anywhere]"
                  >
                    {messages.secretSaveToDescriptions[option]}
                  </span>
                </span>
              </label>
            );
          })}
          {vault ? (
            <p id={vaultHintId} className="m-0 text-og-xs text-og-fg-muted">
              {messages.secretVaultHint(saveTo, vault)}
            </p>
          ) : null}
          {saveToNote}
        </fieldset>
      )}
    </div>
  );
}
