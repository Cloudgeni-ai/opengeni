import type {
  GeneratePasswordSpec,
  HumanInputAnswer,
  HumanInputQuestion,
  HumanInputResponse,
  HumanInputSecretAnswer,
  HumanInputSecretAnswerResult,
  HumanInputSecretSaveTo,
  HumanInputSecretSpec,
} from "@opengeni/sdk";
import { type OpenGeniText } from "@opengeni/react/messages";
import {
  resolveSecretSaveTo,
  secretNewVaultDescriptionText,
  secretNewVaultProblemText,
  secretSaveToChangeText,
  type SecretSaveToChange,
} from "@opengeni/react/timeline-model";

/* ----------------------------------------------------------------------------
   Pure rules for the native secret question: which keyboard and autofill
   traits the field gets, what a submission sends, and how a saved answer
   reads. No React Native imports, so the rules are unit-tested under bun.

   The card belongs to the app that shows it, not to the site the secret is
   for, so the OS password manager would offer (and later save) the app's own
   login there. An existing password and the username therefore never ask for
   autofill; the card names the site instead.
   -------------------------------------------------------------------------- */

/**
 * - `current-password`: an existing password for another site; typed or
 *   pasted, never filled from the app's own saved logins.
 * - `new-password`: the OS may suggest a strong password (the agent allowed
 *   generating one).
 * - `one-time-code`: a code the person just received (number pad, SMS autofill).
 * - `setup-key`: a TOTP seed (`fieldKind: "totp"` stores the seed, not a code).
 * - `off`: an API key, token or note; no autofill.
 */
export type SecretInputMode =
  | "current-password"
  | "new-password"
  | "one-time-code"
  | "setup-key"
  | "off";

/**
 * Generate is offered when the agent allows it, never for a card, an identity
 * or an SSH private key (whose key pairs come from secret_save).
 */
export function secretCanGenerate(spec: HumanInputSecretSpec | null | undefined): boolean {
  return (
    Boolean(spec?.allowGenerate) &&
    spec?.itemType !== "card" &&
    spec?.itemType !== "identity" &&
    spec?.itemType !== "ssh_key"
  );
}

export function secretInputMode(spec: HumanInputSecretSpec | null | undefined): SecretInputMode {
  const autocomplete = spec?.autocomplete;
  if (autocomplete === "one-time-code") return "one-time-code";
  if (autocomplete === "new-password") return "new-password";
  if (autocomplete === "current-password") return "current-password";
  if (autocomplete === "off") return spec?.fieldKind === "totp" ? "setup-key" : "off";
  if (spec?.fieldKind === "totp") return "setup-key";
  // Card numbers, ID numbers and private keys are no website password.
  if (spec?.itemType === "card" || spec?.itemType === "identity" || spec?.itemType === "ssh_key")
    return "off";
  if (spec?.allowGenerate) return "new-password";
  if (spec?.itemType === "api_key" || spec?.itemType === "note") return "off";
  return "current-password";
}

/** The `TextInput` props that make the field secure and autofill-aware. */
export type SecretInputTraits = {
  mode: SecretInputMode;
  secureTextEntry: true;
  autoCorrect: false;
  autoCapitalize: "none";
  spellCheck: false;
  /** iOS. */
  textContentType: "password" | "newPassword" | "oneTimeCode" | "none";
  /** Android autofill hint (RN maps it to the platform constant). */
  autoComplete: "password" | "password-new" | "sms-otp" | "off";
  /** Android. */
  importantForAutofill: "yes" | "no";
  keyboardType: "default" | "number-pad";
  /** iOS strong-password rules, from the question's generator spec. */
  passwordRules?: string | undefined;
};

export function secretInputTraits(
  spec: HumanInputSecretSpec | null | undefined,
): SecretInputTraits {
  const mode = secretInputMode(spec);
  const base = {
    mode,
    secureTextEntry: true,
    autoCorrect: false,
    autoCapitalize: "none",
    spellCheck: false,
  } as const;
  switch (mode) {
    case "current-password":
      return {
        ...base,
        textContentType: "none",
        autoComplete: "off",
        importantForAutofill: "no",
        keyboardType: "default",
      };
    case "new-password": {
      const passwordRules = spec?.generate ? applePasswordRules(spec.generate) : undefined;
      return {
        ...base,
        textContentType: "newPassword",
        autoComplete: "password-new",
        importantForAutofill: "yes",
        keyboardType: "default",
        ...(passwordRules ? { passwordRules } : {}),
      };
    }
    case "one-time-code":
      return {
        ...base,
        textContentType: "oneTimeCode",
        autoComplete: "sms-otp",
        importantForAutofill: "yes",
        keyboardType: "number-pad",
      };
    case "setup-key":
    case "off":
      return {
        ...base,
        textContentType: "none",
        autoComplete: "off",
        importantForAutofill: "no",
        keyboardType: "default",
      };
  }
}

/** The username field: typed or pasted, never filled with the app's own login. */
export const secretUsernameTraits = {
  textContentType: "none",
  autoComplete: "off",
  importantForAutofill: "no",
  autoCorrect: false,
  autoCapitalize: "none",
  spellCheck: false,
} as const;

/**
 * Apple password-rules markup for the iOS strong-password suggestion, from the
 * same spec the server generates with (defaults as in `@opengeni/contracts`).
 */
export function applePasswordRules(spec: GeneratePasswordSpec): string {
  const rules: string[] = [];
  const lower = spec.lowercase ?? true;
  const upper = spec.uppercase ?? true;
  const digits = spec.digits ?? true;
  const symbols = spec.symbols ?? true;
  const requireEach = spec.requireEachClass ?? true;
  // In the rules grammar a hyphen is literal only first in a class, and "]"
  // or a quote cannot appear at all.
  const rawSymbols = spec.symbolSet ?? "!#%+-.:=?@_";
  const symbolSet = (rawSymbols.includes("-") ? "-" : "") + rawSymbols.replace(/[-\]"]/gu, "");
  const classes = [
    lower ? "lower" : null,
    upper ? "upper" : null,
    digits ? "digit" : null,
    symbols && symbolSet ? `[${symbolSet}]` : null,
  ].filter((entry): entry is string => entry !== null);
  if (requireEach) for (const entry of classes) rules.push(`required: ${entry};`);
  else rules.push(`allowed: ${classes.join(", ")};`);
  rules.push(`minlength: ${spec.length ?? 24};`);
  return rules.join(" ");
}

/** What the person picked for one secret question. The value itself lives in a ref. */
export type SecretDraft = {
  generate: boolean;
  username: string;
  saveTo: HumanInputSecretSaveTo;
};

export const SECRET_SAVE_TO_OPTIONS: readonly HumanInputSecretSaveTo[] = [
  "user",
  "task",
  "workspace",
];

/**
 * Save to choices this person may write (the server's `secretSaveTargets`),
 * with the agent's request preselected when it is one of them.
 */
export function secretSaveToChoice(
  spec: HumanInputSecretSpec | null | undefined,
  allowed?: readonly HumanInputSecretSaveTo[] | undefined,
) {
  return resolveSecretSaveTo(
    spec ?? { item: "" },
    allowed && allowed.length > 0 ? allowed : SECRET_SAVE_TO_OPTIONS,
  );
}

export function initialSecretDraft(
  spec: HumanInputSecretSpec | null | undefined,
  allowed?: readonly HumanInputSecretSaveTo[] | undefined,
): SecretDraft {
  return {
    generate: false,
    username: spec?.username?.value ?? "",
    saveTo: secretSaveToChoice(spec, allowed).initial,
  };
}

export function isSecretQuestion(question: Pick<HumanInputQuestion, "kind">): boolean {
  return question.kind === "secret";
}

/**
 * The secret half of a submission. Each answered secret question sends an
 * empty `answers` entry and its value (or a generate spec) only in
 * `secretAnswers`, which the API strips before anything is stored.
 */
export function secretSubmission(
  questions: readonly HumanInputQuestion[],
  drafts: Readonly<Record<string, SecretDraft | undefined>>,
  values: Readonly<Record<string, string | undefined>>,
  requiredMessage: string,
): {
  answers: HumanInputAnswer[];
  secretAnswers: HumanInputSecretAnswer[];
  errors: Record<string, string>;
} {
  const answers: HumanInputAnswer[] = [];
  const secretAnswers: HumanInputSecretAnswer[] = [];
  const errors: Record<string, string> = {};
  for (const question of questions) {
    if (!isSecretQuestion(question)) continue;
    const spec = question.secret;
    const draft = drafts[question.id] ?? initialSecretDraft(spec);
    const value = values[question.id] ?? "";
    const supplied = draft.generate || value.length > 0;
    if (!supplied) {
      if (question.required) errors[question.id] = requiredMessage;
      continue;
    }
    const username = draft.username.trim();
    answers.push({ questionId: question.id, values: [] });
    secretAnswers.push({
      questionId: question.id,
      ...(draft.generate ? { generate: spec?.generate ?? {} } : { value }),
      ...(spec?.username && username ? { username } : {}),
      saveTo: draft.saveTo,
    });
  }
  return { answers, secretAnswers, errors };
}

/**
 * A soft check against the question's `pattern` (anchored, like the HTML
 * attribute). Never blocks; an invalid pattern never warns.
 */
export function secretPatternMismatch(pattern: string | null | undefined, value: string): boolean {
  if (!pattern || value.length === 0) return false;
  let expression: RegExp;
  try {
    expression = new RegExp(`^(?:${pattern})$`, "u");
  } catch {
    return false;
  }
  return !expression.test(value);
}

export type SecretFieldMessages = {
  saveTo: string;
  saveToOption: Record<HumanInputSecretSaveTo, string>;
  /** One line under each Save to choice: who can use the value. */
  saveToDescription: Record<HumanInputSecretSaveTo, string>;
  /** Tag on the choice the agent asked for. */
  saveToRequested: string;
  /** Saving anywhere but where the agent asked: it isn't allowed here, or the person picked another. */
  saveToChanged: (change: SecretSaveToChange) => string;
  /** The site line: "Your login for example.com" (`login`) or "For example.com". */
  forSite: (site: string, login: boolean) => string;
  vaultHint: (vault: string) => string;
  /** Only me, when the person chose a connected vault for new secrets. */
  newVaultDescription: (vault: string) => string;
  /** Why that vault can't take the answer now, shown before anything is typed. */
  newVaultProblem: (vault: Parameters<typeof secretNewVaultProblemText>[1]) => string;
  show: string;
  hide: string;
  generate: string;
  generated: string;
  undo: string;
  looksLike: (example: string) => string;
  patternWarning: string;
  placeholder: Record<SecretInputMode, string>;
  saved: (vaultName: string, itemName: string) => string;
};

export const defaultSecretFieldMessages = (t: OpenGeniText): SecretFieldMessages => ({
  saveTo: t("native.timeline.secretFieldModel.saveTo"),
  saveToOption: {
    user: t("native.timeline.secretFieldModel.onlyMe"),
    task: t("native.timeline.secretFieldModel.thisTask"),
    workspace: t("native.timeline.secretFieldModel.workspace"),
  },
  saveToDescription: {
    user: t("native.timeline.secretFieldModel.onlyMeDescription"),
    task: t("native.timeline.secretFieldModel.thisTaskDescription"),
    workspace: t("native.timeline.secretFieldModel.workspaceDescription"),
  },
  saveToRequested: t("native.timeline.secretFieldModel.suggested"),
  saveToChanged: (change) => secretSaveToChangeText(t, change),
  forSite: (site, login) =>
    login
      ? t("native.timeline.secretFieldModel.yourLoginForSite", { site })
      : t("native.timeline.secretFieldModel.forSite", { site }),
  vaultHint: (vault) => t("native.timeline.secretFieldModel.savesToTheVaultVault", { vault }),
  newVaultDescription: (vault) => secretNewVaultDescriptionText(t, vault),
  newVaultProblem: (vault) => secretNewVaultProblemText(t, vault),
  show: t("native.timeline.secretFieldModel.showSecret"),
  hide: t("native.timeline.secretFieldModel.hideSecret"),
  generate: t("native.timeline.secretFieldModel.generate"),
  generated: t("native.timeline.secretFieldModel.aStrongPasswordWillBe"),
  undo: t("native.timeline.secretFieldModel.undo"),
  looksLike: (example) => t("native.timeline.secretFieldModel.looksLikeExample", { example }),
  patternWarning: t("native.timeline.secretFieldModel.thisDoesnTMatchThe"),
  placeholder: {
    "current-password": t("native.timeline.secretFieldModel.password"),
    "new-password": t("native.timeline.secretFieldModel.newPassword"),
    "one-time-code": t("native.timeline.secretFieldModel.code"),
    "setup-key": t("native.timeline.secretFieldModel.setupKeyOrOtpauthLink"),
    off: t("native.timeline.secretFieldModel.value"),
  },
  saved: (vaultName, itemName) =>
    t("native.timeline.secretFieldModel.savedToVaultnameItemname", { vaultName, itemName }),
});

/** The answered chip: where the value went, never the value. */
export function secretSavedLabel(
  t: OpenGeniText,
  result: Pick<HumanInputSecretAnswerResult, "vaultName" | "itemName">,
  messages: Pick<SecretFieldMessages, "saved"> = defaultSecretFieldMessages(t),
): string {
  return messages.saved(result.vaultName, result.itemName);
}

/**
 * The lines of a settled answer bubble. A secret answer reads as where it was
 * saved ("Saved to Private › GitHub"); its value never reaches the timeline.
 */
export function humanInputAnswerLines(
  answers: readonly { questionId: string; label: string; values: readonly string[] }[],
  response: HumanInputResponse,
  saved: (vaultName: string, itemName: string) => string,
  multiple: boolean,
): { questionId: string; text: string; secret: boolean }[] {
  const secrets = new Map(
    response.outcome === "answered"
      ? response.answers.flatMap((answer) =>
          answer.secret ? [[answer.questionId, answer.secret] as const] : [],
        )
      : [],
  );
  return answers.map((answer) => {
    const prefix = multiple ? `${answer.label}: ` : "";
    const secret = secrets.get(answer.questionId);
    return secret
      ? {
          questionId: answer.questionId,
          text: `${prefix}${saved(secret.vaultName, secret.itemName)}`,
          secret: true,
        }
      : {
          questionId: answer.questionId,
          text: `${prefix}${answer.values.join(", ")}`,
          secret: false,
        };
  });
}
