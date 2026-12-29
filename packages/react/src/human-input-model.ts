import type {
  GeneratePasswordSpec,
  HumanInputAnswer,
  HumanInputQuestion,
  HumanInputNewSecretsVault,
  HumanInputSecretAnswer,
  HumanInputSecretAnswerResult,
  HumanInputSecretSaveTo,
  HumanInputSecretSpec,
  SessionHumanInputRequest,
} from "@opengeni/sdk";
import { OpenGeniApiError } from "@opengeni/sdk";
import { secretUseApprovalIdFromQuestionId } from "@opengeni/sdk/secret-use-approval";
import { type OpenGeniText } from "./messages/runtime";

/* Pure drafting and validation rules for structured human-input requests,
   shared by the web HumanInputForm and non-DOM renderers. */

/**
 * Host-owned choice questions (a Skill review, a secret approval) take only
 * their own options; every other choice question also offers Other.
 */
export function choiceOffersOther(
  question: Pick<HumanInputQuestion, "id" | "skillReview">,
): boolean {
  return !question.skillReview && secretUseApprovalIdFromQuestionId(question.id) === null;
}

/**
 * Whether a card offers "Let the agent decide". Secret questions, Skill
 * reviews and secret-use approvals stay with the person, as do settled
 * requests. The server applies the same rule.
 */
export function humanInputAgentMayDecide(
  request: Pick<SessionHumanInputRequest, "questions"> &
    Partial<Pick<SessionHumanInputRequest, "origin" | "status">>,
): boolean {
  if ((request.origin ?? "tool_call") !== "tool_call") return false;
  if (request.status !== undefined && request.status !== "pending") return false;
  return (
    request.questions.length > 0 &&
    request.questions.every(
      (question) =>
        question.kind !== "secret" &&
        question.secret == null &&
        question.skillReview == null &&
        secretUseApprovalIdFromQuestionId(question.id) === null,
    )
  );
}

export type HumanInputAnswerDraft = {
  values: string[];
  other: string;
  otherSelected: boolean;
};

export type HumanInputFormMessages = {
  title: string;
  description: string;
  submit: string;
  /** The submit label when the request asks one question; falls back to {@link submit}. */
  submitOne?: string;
  skip: string;
  /**
   * The one secondary action on an ordinary question: the agent chooses.
   * Optional so a host's complete message set from before it existed stays
   * valid; unset, the card uses the default copy.
   */
  letAgentDecide?: string | undefined;
  /** Shown in place of that action once an agent was asked to decide; optional like `letAgentDecide`. */
  agentDeciding?: string | undefined;
  submitting: string;
  other: string;
  deadlineLabel: string;
  formatDeadline: (value: string) => string;
  required: string;
  otherRequired: string;
  minSelections: (count: number) => string;
  maxSelections: (count: number) => string;
  optional: string;
  /** Shown when the question list overflows the card and more content is below. */
  moreBelow: string;
  questionCount: (count: number) => string;
  collapse: string;
  expand: string;
  selectionHint: (min: number | null | undefined, max: number | null | undefined) => string | null;
  /** Secret questions (`kind: "secret"`). */
  secretShow: string;
  secretHide: string;
  secretGenerate: string;
  /** Shown in place of the input when the server will generate the value. */
  secretWillGenerate: string;
  secretUndo: string;
  secretSaveTo: string;
  secretSaveToOptions: Record<HumanInputSecretSaveTo, string>;
  /** One line under each Save to choice: who can use the value. */
  secretSaveToDescriptions: Record<HumanInputSecretSaveTo, string>;
  /** Tag on the Save to choice the agent asked for. */
  secretSaveToRequested: string;
  /**
   * The card's site line: whose credentials go here. `site` is the host of
   * the question's `website` ("example.com"); `login` is true for login items.
   */
  secretForSite: (site: string, login: boolean) => string;
  /** One line under Save to: where the value goes. `vault` is the agent's named vault, if any. */
  secretVaultHint: (saveTo: HumanInputSecretSaveTo, vault: string | null) => string;
  /** Only me, when the person chose a connected vault for new secrets. */
  secretNewVaultDescription: (vault: string) => string;
  /** Why that vault can't take the answer now, shown before anything is typed. */
  secretNewVaultProblem: (vault: SecretNewVaultWithProblem) => string;
  /** The requested Save to is not allowed for this person. */
  secretSaveToDowngraded: (
    requested: HumanInputSecretSaveTo,
    actual: HumanInputSecretSaveTo,
  ) => string;
  /** The person picked a Save to other than the one the agent asked for. */
  secretSaveToChanged: (
    requested: HumanInputSecretSaveTo,
    actual: HumanInputSecretSaveTo,
  ) => string;
  secretLooksLike: (example: string) => string;
  /** Soft warning only: the value does not match the agent's pattern. */
  secretPatternWarning: (looksLike: string | null) => string;
  /** The answered chip: "Saved to Private › GitHub". */
  secretSaved: (vaultName: string, itemName: string) => string;
};

const SAVE_TO_IN_SENTENCE = (t: OpenGeniText): Record<HumanInputSecretSaveTo, string> => ({
  user: t("humanInputModel.onlyMe"),
  task: t("humanInputModel.thisTask"),
  workspace: t("humanInputModel.thisWorkspace"),
});

export const defaultHumanInputFormMessages = (t: OpenGeniText): HumanInputFormMessages => ({
  title: t("humanInputModel.inputRequired"),
  /** Multi-question chrome has no default subtitle; hosts may still override. */
  description: "",
  submit: t("humanInputModel.sendAnswers"),
  submitOne: t("humanInputModel.sendAnswer"),
  skip: t("humanInputModel.skip"),
  letAgentDecide: t("humanInputModel.letTheAgentDecide"),
  agentDeciding: t("humanInputModel.yourAgentIsDeciding"),
  submitting: t("humanInputModel.submitting"),
  other: t("humanInputModel.other"),
  deadlineLabel: t("humanInputModel.expires"),
  formatDeadline: (value) => formatDeadline(t, value),
  required: t("humanInputModel.thisQuestionIsRequired"),
  otherRequired: t("humanInputModel.enterAValueForOther"),
  minSelections: (count) => t("humanInputModel.chooseAtLeastOptions", { count }),
  maxSelections: (count) => t("humanInputModel.chooseNoMoreThanOptions", { count }),
  optional: t("humanInputModel.optional"),
  moreBelow: t("humanInputModel.moreBelow"),
  questionCount: (count) => `${count} questions`,
  collapse: t("humanInputModel.collapse"),
  expand: t("humanInputModel.expand"),
  selectionHint: (min, max) => {
    if (min != null && max != null) return t("humanInputModel.chooseMinMax", { min, max });
    if (min != null) return t("humanInputModel.chooseAtLeastMin", { min });
    if (max != null) return t("humanInputModel.chooseUpToMax", { max });
    return null;
  },
  secretShow: t("humanInputModel.show"),
  secretHide: t("humanInputModel.hide"),
  secretGenerate: t("humanInputModel.generate"),
  secretWillGenerate: t("humanInputModel.aStrongPasswordWillBe"),
  secretUndo: t("humanInputModel.undo"),
  secretSaveTo: t("humanInputModel.saveTo"),
  secretSaveToOptions: {
    user: t("humanInputModel.onlyMe"),
    task: t("humanInputModel.thisTask2"),
    workspace: t("humanInputModel.thisWorkspace2"),
  },
  secretSaveToDescriptions: {
    user: t("humanInputModel.onlyMeDescription"),
    task: t("humanInputModel.thisTaskDescription"),
    workspace: t("humanInputModel.thisWorkspaceDescription"),
  },
  secretSaveToRequested: t("humanInputModel.saveToRequested"),
  secretForSite: (site, login) =>
    login
      ? t("humanInputModel.yourLoginForSite", { site })
      : t("humanInputModel.forSite", { site }),
  secretVaultHint: (saveTo, vault) =>
    vault
      ? t("humanInputModel.savesToTheVaultVault", { vault })
      : saveTo === "user"
        ? t("humanInputModel.savesToYourPrivateVault")
        : saveTo === "task"
          ? t("humanInputModel.savesToThisTask")
          : t("humanInputModel.savesToTheWorkspaceVault"),
  secretNewVaultDescription: (vault) => secretNewVaultDescriptionText(t, vault),
  secretNewVaultProblem: (vault) => secretNewVaultProblemText(t, vault),
  secretSaveToDowngraded: (requested, actual) =>
    secretSaveToChangeText(t, { requested, actual, reason: "unavailable" }),
  secretSaveToChanged: (requested, actual) =>
    secretSaveToChangeText(t, { requested, actual, reason: "chosen" }),
  secretLooksLike: (example) => t("humanInputModel.looksLikeExample", { example }),
  secretPatternWarning: (looksLike) =>
    looksLike
      ? t("humanInputModel.thisDoesnTLookLike", { looksLike })
      : t("humanInputModel.thisDoesnTMatchThe"),
  secretSaved: (vaultName, itemName) =>
    t("humanInputModel.savedToVaultnameItemname", { vaultName, itemName }),
});

/**
 * The default copy overlaid with a host's. A host that sets its own submit
 * label keeps it for single questions too, unless it also sets submitOne.
 */
export function mergeHumanInputFormMessages(
  defaults: HumanInputFormMessages,
  overrides?: Partial<HumanInputFormMessages>,
): HumanInputFormMessages {
  const merged = { ...defaults, ...overrides };
  if (overrides?.submit !== undefined && overrides.submitOne === undefined)
    merged.submitOne = overrides.submit;
  return merged;
}

/**
 * Text, single- and multi-select drafts. Secret questions are not drafted:
 * their value lives only in an uncontrolled input and is collected with
 * {@link secretAnswerFromReading} at submit time.
 */
export function answersFromDrafts(
  t: OpenGeniText,
  questions: HumanInputQuestion[],
  drafts: Record<string, HumanInputAnswerDraft>,
  messageOverrides: Partial<HumanInputFormMessages> = {},
): { answers: HumanInputAnswer[]; errors: Record<string, string> } {
  const messages = { ...defaultHumanInputFormMessages(t), ...messageOverrides };
  const answers: HumanInputAnswer[] = [];
  const errors: Record<string, string> = {};
  for (const question of questions) {
    if (question.kind === "secret") continue;
    const draft = drafts[question.id] ?? emptyDraft();
    const values = question.kind === "text" ? draft.values.filter(Boolean) : draft.values;
    const other = draft.otherSelected ? draft.other : "";
    const hasOther = Boolean(other.trim());
    const supplied = values.length + (hasOther ? 1 : 0);

    // Other-selected-but-empty must win over generic "required" — otherwise the
    // user sees the wrong diagnosis next to a clearly selected control.
    if (question.kind !== "text" && draft.otherSelected && !hasOther) {
      errors[question.id] = messages.otherRequired;
      continue;
    }

    if (question.required && supplied === 0) {
      errors[question.id] = messages.required;
      continue;
    }
    if (question.kind !== "text") {
      const min = question.validation?.minSelections;
      const max = question.kind === "single_select" ? 1 : question.validation?.maxSelections;
      if (min != null && supplied < min) {
        errors[question.id] = messages.minSelections(min);
        continue;
      }
      if (max != null && supplied > max) {
        errors[question.id] = messages.maxSelections(max);
        continue;
      }
    }
    if (supplied > 0) {
      answers.push({
        questionId: question.id,
        values,
        ...(hasOther ? { other } : {}),
      });
    }
  }
  return { answers, errors };
}

export function initialDrafts(
  questions: HumanInputQuestion[],
): Record<string, HumanInputAnswerDraft> {
  return Object.fromEntries(questions.map((question) => [question.id, emptyDraft()]));
}

export function emptyDraft(): HumanInputAnswerDraft {
  return { values: [], other: "", otherSelected: false };
}

/** Several may be picked, and none has to be: picking none is an answer too. */
const takesNone = (
  question: Pick<HumanInputQuestion, "kind" | "required" | "validation">,
): boolean =>
  question.kind === "multi_select" &&
  !question.required &&
  !((question.validation?.minSelections ?? 0) > 0);

/** Whether an answer without anything in it says "none of these" to the only question. */
export function humanInputSaysNone(
  questions: readonly Pick<HumanInputQuestion, "id" | "kind" | "required" | "validation">[],
  drafts: Record<string, HumanInputAnswerDraft> = {},
): boolean {
  const [only] = questions;
  if (questions.length !== 1 || !only || !takesNone(only)) return false;
  const { otherSelected, values } = drafts[only.id] ?? emptyDraft();
  return !otherSelected && values.length === 0;
}

/**
 * Whether the button that sends the answers, or goes on to the next question,
 * has nothing to go on with yet: the question on screen needs an answer, or on
 * the last one nothing was picked or written at all, and none of them can be
 * answered that way. A secret's field says itself what it is missing.
 */
export function humanInputNothingToSend(
  questions: readonly HumanInputQuestion[],
  drafts: Record<string, HumanInputAnswerDraft>,
  step: number,
): boolean {
  const empty = (question: HumanInputQuestion) => {
    if (question.kind === "secret") return false;
    const { other, otherSelected, values } = drafts[question.id] ?? emptyDraft();
    return !(otherSelected && other.trim()) && !values.some((value) => value.trim());
  };
  const shown = questions[step];
  if (shown?.required && empty(shown)) return true;
  if (step !== questions.length - 1 || !questions.every(empty)) return false;
  return !questions.some((each) => takesNone(each) && !drafts[each.id]?.otherSelected);
}

export function formatDeadline(t: OpenGeniText, value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const ms = date.getTime() - Date.now();
  if (ms <= 0) return t("humanInputModel.deadlinePassed");
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return t("humanInputModel.inUnderAMinute");
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours}h`;
  return date.toLocaleString(t.locale);
}

/** The form heading: a single question leads with its own label/prompt. */
export function humanInputHeading(
  questions: readonly HumanInputQuestion[],
  messages: Pick<HumanInputFormMessages, "title" | "description">,
): { title: string; description: string | null } {
  const single = questions.length === 1 ? questions[0]! : null;
  return {
    title: single ? (single.label ?? single.prompt) : messages.title,
    description: single
      ? single.label
        ? single.prompt
        : (single.helpText ?? null)
      : messages.description || null,
  };
}

/* ---- secret questions ------------------------------------------------------ */

export const SECRET_SAVE_TO_ORDER: readonly HumanInputSecretSaveTo[] = [
  "user",
  "task",
  "workspace",
];

export type SecretAutocomplete = "new-password" | "one-time-code" | "off";

/**
 * The `autocomplete` token for the secret input. The card is a page of the
 * app that shows it, not of the site the secret is for, so a password
 * manager that fills "current-password" offers the app's own saved login.
 * A concealed value is therefore always "new-password" (browsers never fill
 * a stored password there), a TOTP field asks for a one-time code, and
 * anything that is no website password is "off".
 */
export function secretAutocomplete(spec: HumanInputSecretSpec): SecretAutocomplete {
  if (spec.autocomplete === "one-time-code" || spec.fieldKind === "totp") return "one-time-code";
  if (spec.autocomplete === "off") return "off";
  // Card numbers, ID numbers and private keys are no website password.
  if (spec.itemType === "card" || spec.itemType === "identity" || spec.itemType === "ssh_key")
    return "off";
  if (spec.fieldKind === "text") return "off";
  return "new-password";
}

/**
 * Opt-outs for password-manager extensions on every card field, so none of
 * them offers or fills the app's own saved login (1Password, LastPass,
 * Bitwarden, Dashlane, Proton Pass). The person can still type or paste.
 */
export const SECRET_AUTOFILL_OPT_OUT = {
  "data-1p-ignore": "true",
  "data-lpignore": "true",
  "data-bwignore": "true",
  "data-form-type": "other",
  "data-protonpass-ignore": "true",
} as const;

/**
 * The site the secret is for, from the question's `website`: its host without
 * a leading "www." ("https://www.example.com/login" → "example.com"), or null
 * when there is no usable web address.
 */
export function secretWebsiteHost(spec: Pick<HumanInputSecretSpec, "website">): string | null {
  const raw = spec.website?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//iu.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.replace(/^www\./iu, "");
  return host.includes(".") || host === "localhost" ? host : null;
}

/** Digits keyboard on phones for one-time codes. */
export function secretInputMode(spec: HumanInputSecretSpec): "numeric" | undefined {
  return secretAutocomplete(spec) === "one-time-code" ? "numeric" : undefined;
}

/** A plain-text field kind is not concealed (no show/hide). */
export function secretConcealed(spec: HumanInputSecretSpec): boolean {
  return spec.fieldKind !== "text";
}

/**
 * Generate is offered for concealed values the agent allows to be generated:
 * passwords and keys, never a card, an identity or an SSH private key (whose
 * key pairs come from secret_save).
 */
export function secretCanGenerate(spec: HumanInputSecretSpec): boolean {
  return (
    Boolean(spec.allowGenerate || spec.generate) &&
    spec.fieldKind !== "totp" &&
    spec.itemType !== "card" &&
    spec.itemType !== "identity" &&
    spec.itemType !== "ssh_key"
  );
}

/** The input's label: "Password", "API key", "One-time code", or the field name. */
export function secretFieldLabel(t: OpenGeniText, spec: HumanInputSecretSpec): string {
  const field = spec.field?.trim() ? spec.field : "password";
  switch (
    field
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, " ")
  ) {
    case "password":
      if (spec.fieldKind === "totp") return t("humanInputModel.oneTimeCode");
      if (spec.itemType === "api_key") return t("humanInputModel.apiKey");
      if (spec.itemType === "note") return t("humanInputModel.note");
      return t("humanInputModel.password");
    case "username":
    case "user name":
      return t("humanInputModel.username");
    case "otp":
    case "totp":
    case "one time code":
    case "one time password":
    case "verification code":
      return t("humanInputModel.oneTimeCode");
    case "apikey":
    case "api key":
      return t("humanInputModel.apiKey");
    case "pin":
      return t("humanInputModel.pin");
    case "token":
      return t("humanInputModel.token");
    case "access token":
      return t("humanInputModel.accessToken");
    case "client id":
      return t("humanInputModel.clientId");
    case "client secret":
      return t("humanInputModel.clientSecret");
    default:
      return humanizeSecretField(field);
  }
}

const FIELD_ACRONYMS: Record<string, string> = {
  api: "API",
  aws: "AWS",
  db: "DB",
  gcp: "GCP",
  id: "ID",
  ip: "IP",
  jwt: "JWT",
  mfa: "MFA",
  oauth: "OAuth",
  otp: "OTP",
  sas: "SAS",
  smtp: "SMTP",
  ssh: "SSH",
  sso: "SSO",
  url: "URL",
  uri: "URI",
};

/**
 * A field id the agent named like code ("access_key_id", "clientSecret")
 * reads as words ("Access key ID"). Anything already written as words
 * (with a space) stays as the agent wrote it.
 */
export function humanizeSecretField(field: string): string {
  const trimmed = field.trim();
  if (!trimmed || /\s/u.test(trimmed) || !/[_\-.]|[a-z][A-Z]/u.test(trimmed)) return trimmed;
  const words = trimmed
    .replace(/([a-z\d])([A-Z])/gu, "$1 $2")
    .split(/[_\-.\s]+/u)
    .filter(Boolean)
    .map((word) => acronym(word) ?? word.toLowerCase());
  const [first = "", ...rest] = words;
  const head = acronym(first) ? first : first.charAt(0).toUpperCase() + first.slice(1);
  return [head, ...rest].join(" ");
}

/** Own keys only: a field named like "constructor_id" must not hit Object's prototype. */
function acronym(word: string): string | undefined {
  const lower = word.toLowerCase();
  return Object.hasOwn(FIELD_ACRONYMS, lower) ? FIELD_ACRONYMS[lower] : undefined;
}

function comparableWords(text: string): string {
  return ` ${text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()} `;
}

/** The field label only repeats the card's heading ("Access key ID" under "AWS access key ID"). */
export function secretLabelRepeatsTitle(label: string, title: string): boolean {
  const words = comparableWords(label);
  return words.trim().length > 0 && comparableWords(title).includes(words);
}

/** Translate the standard paired username label, not a prompt written by the agent. */
export function secretUsernameLabel(t: OpenGeniText, prompt: string): string {
  const name = prompt.trim().toLowerCase();
  return name === "username" || name === "user name" ? t("humanInputModel.username") : prompt;
}

export type SecretSaveToChoice = {
  /** What the agent asked for (contract default: "user"). */
  requested: HumanInputSecretSaveTo;
  /** The initial selection: the request, or the best allowed target. */
  initial: HumanInputSecretSaveTo;
  /** True when the request is not allowed and was replaced. */
  downgraded: boolean;
  /** Allowed choices in display order. */
  options: HumanInputSecretSaveTo[];
};

/**
 * Where the card will save, when that is not where the agent asked:
 * `unavailable` when the person can't save there, `chosen` when they picked
 * another target. Null when it saves where the agent asked.
 */
export type SecretSaveToChange = {
  requested: HumanInputSecretSaveTo;
  actual: HumanInputSecretSaveTo;
  reason: "unavailable" | "chosen";
};

export function secretSaveToChange(
  choice: SecretSaveToChoice,
  saveTo: HumanInputSecretSaveTo,
): SecretSaveToChange | null {
  if (saveTo === choice.requested) return null;
  return {
    requested: choice.requested,
    actual: saveTo,
    reason: choice.downgraded ? "unavailable" : "chosen",
  };
}

/** The card's note for a changed Save to, shared by the web and native cards. */
export function secretSaveToChangeText(t: OpenGeniText, change: SecretSaveToChange): string {
  const names = SAVE_TO_IN_SENTENCE(t);
  return t(
    change.reason === "unavailable"
      ? "humanInputModel.youCanTSaveTo"
      : "humanInputModel.agentSuggestedSaveTo",
    { requested: names[change.requested], actual: names[change.actual] },
  );
}

/**
 * Filter Save to by what this person may write. A request that is not allowed
 * falls back to the most private allowed target (Only me, then This task).
 */
export function resolveSecretSaveTo(
  spec: HumanInputSecretSpec,
  allowed: readonly HumanInputSecretSaveTo[] = SECRET_SAVE_TO_ORDER,
): SecretSaveToChoice {
  const requested = spec.saveTo ?? "user";
  const options = SECRET_SAVE_TO_ORDER.filter((target) => allowed.includes(target));
  if (options.includes(requested)) {
    return { requested, initial: requested, downgraded: false, options };
  }
  // Nothing allowed is a host error; keep the request so the server decides.
  if (options.length === 0) {
    return { requested, initial: requested, downgraded: false, options: [requested] };
  }
  return { requested, initial: options[0]!, downgraded: true, options };
}

/** The connected vault that takes one question's Only me answer. */
export type SecretNewVault = Pick<HumanInputNewSecretsVault, "name" | "problem">;
export type SecretNewVaultWithProblem = SecretNewVault & {
  problem: NonNullable<SecretNewVault["problem"]>;
};

/** Where this question's answer goes when the person chose a connected vault for new secrets. */
export function secretNewVaultFor(
  vault: HumanInputNewSecretsVault | null | undefined,
  questionId: string,
  saveTo: HumanInputSecretSaveTo,
): SecretNewVault | null {
  return vault && saveTo === "user" && vault.questionIds.includes(questionId) ? vault : null;
}

export function secretNewVaultDescriptionText(t: OpenGeniText, vault: string): string {
  return t("humanInputModel.onlyMeVaultDescription", { vault });
}

const NEW_VAULT_PROBLEM_KEYS = {
  needs_sign_in: "humanInputModel.newSecretsVaultNeedsSignIn",
  not_available_here: "humanInputModel.newSecretsVaultNotAvailableHere",
  not_in_chat_list: "humanInputModel.newSecretsVaultNotInChatList",
  read_only: "humanInputModel.newSecretsVaultReadOnly",
} as const;

/** The card's note when the chosen vault can't take the answer, shared by the web and native cards. */
export function secretNewVaultProblemText(
  t: OpenGeniText,
  vault: SecretNewVaultWithProblem,
): string {
  return t(NEW_VAULT_PROBLEM_KEYS[vault.problem], { vault: vault.name });
}

/**
 * The server's own sentence when the chosen vault refused an answer: what
 * happened, and that the typed value is still in the card. Undefined for any
 * other error.
 */
export function secretAnswerRefusalText(error: unknown): string | undefined {
  // Read here, not with `serverRefusalText`: the session-only entry has no UI.
  if (!(error instanceof OpenGeniApiError)) return undefined;
  if (error.details?.code !== "secret_answer_not_saved") return undefined;
  try {
    const { message } = JSON.parse(error.body) as { message?: unknown };
    return typeof message === "string" && message ? message : undefined;
  } catch {
    return undefined;
  }
}

/** The vault the agent named applies only to the scope it asked for. */
export function secretVaultForTarget(
  spec: HumanInputSecretSpec,
  saveTo: HumanInputSecretSaveTo,
): string | null {
  return spec.vault && saveTo === (spec.saveTo ?? "user") ? spec.vault : null;
}

/**
 * Soft check against the agent's `pattern` (a regular expression searched in
 * the value, not anchored). Never blocks submit; an invalid pattern is ignored.
 */
export function secretPatternMismatch(pattern: string | null | undefined, value: string): boolean {
  if (!pattern || !value) return false;
  let expression: RegExp;
  try {
    expression = new RegExp(pattern, "u");
  } catch {
    try {
      expression = new RegExp(pattern);
    } catch {
      return false;
    }
  }
  return !expression.test(value);
}

/** What a secret field holds at submit time. `value` exists only for this call. */
export type SecretFieldReading = {
  value: string | null;
  generate: GeneratePasswordSpec | null;
  username: string | null;
  saveTo: HumanInputSecretSaveTo;
};

/**
 * Build the write-only `secretAnswers` entry and the public answer for one
 * secret question. The public answer has no values: the server adds the
 * saved reference. Returns null for an unanswered optional question.
 */
export function secretAnswerFromReading(
  t: OpenGeniText,
  question: HumanInputQuestion,
  reading: SecretFieldReading,
  messageOverrides: Partial<HumanInputFormMessages> = {},
): { answer: HumanInputAnswer; secretAnswer: HumanInputSecretAnswer } | { error: string } | null {
  const messages = { ...defaultHumanInputFormMessages(t), ...messageOverrides };
  const value = reading.generate ? null : reading.value || null;
  if (!reading.generate && value === null) {
    return question.required ? { error: messages.required } : null;
  }
  const username = reading.username?.trim() || null;
  const secretAnswer: HumanInputSecretAnswer = {
    questionId: question.id,
    ...(reading.generate ? { generate: reading.generate } : { value: value! }),
    ...(username ? { username } : {}),
    saveTo: reading.saveTo,
  };
  return { answer: { questionId: question.id, values: [] }, secretAnswer };
}

/** The answered chip label, never a value. */
export function secretAnswerLabel(
  t: OpenGeniText,
  result: HumanInputSecretAnswerResult,
  messageOverrides: Partial<HumanInputFormMessages> = {},
): string {
  const messages = { ...defaultHumanInputFormMessages(t), ...messageOverrides };
  const { saveTo, vaultName, itemName } = result;
  const displayName =
    saveTo === "task" && vaultName === "Task"
      ? t("humanInputModel.taskVaultName")
      : saveTo === "user" && vaultName === "Private"
        ? t("humanInputModel.privateVaultName")
        : saveTo === "workspace" && vaultName === "Shared"
          ? t("humanInputModel.sharedVaultName")
          : vaultName;
  return messages.secretSaved(displayName, itemName);
}
