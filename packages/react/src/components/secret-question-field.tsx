import type {
  GeneratePasswordSpec,
  HumanInputNewSecretsVault,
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
  secretLabelRepeatsTitle,
  secretNewVaultFor,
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
import { SegmentedControl } from "../ui/segmented-control";

/** Read and clear one secret field at submit time; the value never enters React state. */
export type SecretFieldHandle = {
  read: () => SecretFieldReading;
  clear: () => void;
  focus: () => void;
};

const INPUT_CLASS =
  "h-9 w-full min-w-0 rounded-og-md border border-og-border bg-og-surface-1 px-3 text-og-sm text-og-fg outline-hidden placeholder:text-og-fg-subtle focus:border-og-accent disabled:opacity-50 pointer-coarse:h-11";

export type SecretQuestionFieldProps = {
  question: HumanInputQuestion & { secret: HumanInputSecretSpec };
  fieldId: string;
  messages: HumanInputFormMessages;
  autoFocus: boolean;
  /** Save to targets this person may write. Defaults to all three. */
  allowedSaveTo?: readonly HumanInputSecretSaveTo[] | undefined;
  /** The connected vault this person chose for new secrets (the request's `newSecretsVault`). */
  newSecretsVault?: HumanInputNewSecretsVault | undefined;
  error?: string | undefined;
  /** Question prompt chrome rendered by the form (multi-question cards). */
  describedBy?: string | undefined;
  /**
   * The card's heading asks this question and names its site: the field
   * leaves the site out and hides a label that only repeats the heading.
   */
  inHeader?: boolean | undefined;
  /** Sending: Save to can't change (the form's fieldset disables the inputs). */
  disabled?: boolean | undefined;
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
 *
 * Compact by design: the format hint is the placeholder, Save to is one
 * segmented control with the chosen target's line (and a named vault) under it.
 */
export function SecretQuestionField({
  question,
  fieldId,
  messages,
  autoFocus,
  allowedSaveTo,
  newSecretsVault,
  error,
  describedBy,
  inHeader = false,
  disabled = false,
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
  const saveToLabelId = `${saveToId}-label`;
  const saveToDescriptionId = `${saveToId}-description`;
  // The form's heading names the site under this id when it carries the question.
  const siteId = `${fieldId}-site`;
  const warningId = `${fieldId}-pattern`;
  const errorId = `${fieldId}-error`;
  const saveToNoteId = `${fieldId}-save-to-note`;
  // The person's own choice of vault decides over the vault the agent named.
  const newVault = secretNewVaultFor(newSecretsVault, question.id, saveTo);
  const newVaultProblem = newVault?.problem ? { ...newVault, problem: newVault.problem } : null;
  const newVaultProblemId = `${fieldId}-new-vault`;
  const vault = newVault ? null : secretVaultForTarget(spec, saveTo);
  // A label that only repeats the heading ("AWS access key ID" over "Access
  // key ID") stays for assistive tech; a username beside it keeps it visible.
  const labelHidden =
    inHeader && !spec.username && secretLabelRepeatsTitle(label, question.label ?? question.prompt);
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

  const newVaultNote = newVaultProblem ? (
    <p
      id={newVaultProblemId}
      data-secret-new-vault-problem={newVaultProblem.problem}
      className="m-0 flex items-start gap-1.5 text-og-xs text-og-fg"
    >
      <TriangleAlertIcon
        aria-hidden="true"
        className="mt-px size-3.5 shrink-0 text-og-status-running"
      />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {messages.secretNewVaultProblem(newVaultProblem)}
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
      showWarning ? warningId : null,
      newVaultProblem ? newVaultProblemId : null,
      error ? errorId : null,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const focusUsername = autoFocus && Boolean(spec.username) && !spec.username?.value;
  const singleTarget = saveToChoice.options.length === 1;
  const suggested = saveTo === saveToChoice.requested && !saveToChoice.downgraded;
  const saveToDescription = (
    <p
      id={saveToDescriptionId}
      data-secret-save-to-description=""
      className="m-0 text-og-xs leading-[1.125rem] text-og-fg-muted [overflow-wrap:anywhere]"
    >
      {singleTarget ? (
        <>
          {messages.secretSaveTo}:{" "}
          <span className="font-medium text-og-fg">{messages.secretSaveToOptions[saveTo]}</span>
          {" · "}
        </>
      ) : suggested ? (
        <>
          <span data-secret-save-to-requested="" className="font-medium text-og-accent">
            {messages.secretSaveToRequested}
          </span>
          {" · "}
        </>
      ) : null}
      {newVault
        ? messages.secretNewVaultDescription(newVault.name)
        : messages.secretSaveToDescriptions[saveTo]}
      {vault ? <span data-secret-vault=""> {messages.secretVaultHint(saveTo, vault)}.</span> : null}
    </p>
  );

  return (
    <div className="flex min-w-0 flex-col gap-2.5" data-secret-question={question.id}>
      {site && !inHeader ? (
        <p
          id={siteId}
          data-secret-site=""
          className="m-0 flex min-w-0 items-center gap-1.5 text-og-xs text-og-fg-muted"
        >
          <GlobeIcon aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {messages.secretForSite(site, (spec.itemType ?? "login") === "login")}
          </span>
        </p>
      ) : null}
      {spec.username ? (
        <div className="flex min-w-0 flex-col gap-1">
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

      <div className="flex min-w-0 flex-col gap-1">
        <label
          htmlFor={serverGenerate ? undefined : inputId}
          className={labelHidden ? "sr-only" : "text-og-sm font-medium text-og-fg"}
        >
          {label}
        </label>
        {serverGenerate ? (
          <div
            className="flex min-h-9 items-center gap-2 rounded-og-md border border-dashed border-og-border px-3 text-og-sm text-og-fg pointer-coarse:min-h-11"
            data-secret-server-generate=""
          >
            <span role="status" className="min-w-0 flex-1">
              {messages.secretWillGenerate}
            </span>
            <button
              type="button"
              onClick={undoServerGenerate}
              className="og-link inline-flex min-h-9 shrink-0 items-center text-og-sm pointer-coarse:min-h-11"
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
                placeholder={spec.looksLike ? messages.secretLooksLike(spec.looksLike) : undefined}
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
                  className="absolute inset-y-0 right-0 inline-flex w-9 items-center justify-center rounded-r-og-md text-og-fg-muted transition-colors hover:text-og-fg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-og-accent/55 pointer-coarse:w-11"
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
                className="inline-flex h-9 shrink-0 items-center rounded-og-md border border-og-border bg-og-surface-1 px-3 text-og-sm font-medium text-og-fg transition-colors hover:bg-og-hover disabled:opacity-50 pointer-coarse:h-11"
              >
                {messages.secretGenerate}
              </button>
            ) : null}
          </div>
        )}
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

      {singleTarget ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          {saveToDescription}
          {newVaultNote}
          {saveToNote}
        </div>
      ) : (
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
            <span id={saveToLabelId} className="text-og-sm font-medium text-og-fg">
              {messages.secretSaveTo}
            </span>
            <SegmentedControl<HumanInputSecretSaveTo>
              id={saveToId}
              data-secret-save-to=""
              size="sm"
              disabled={disabled}
              aria-labelledby={saveToLabelId}
              aria-describedby={
                [saveToDescriptionId, saveToChanged ? saveToNoteId : null]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
              value={saveTo}
              onValueChange={setSaveTo}
              options={saveToChoice.options.map((option) => ({
                value: option,
                label: messages.secretSaveToOptions[option],
              }))}
            />
          </div>
          {saveToDescription}
          {newVaultNote}
          {saveToNote}
        </div>
      )}
    </div>
  );
}
