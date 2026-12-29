export type HumanInputQuestionKind = "text" | "single_select" | "multi_select" | "secret";

/** Options for a generated password (see `@opengeni/contracts` GeneratePasswordSpec). */
export type GeneratePasswordSpec = {
  length?: number | undefined;
  lowercase?: boolean | undefined;
  uppercase?: boolean | undefined;
  digits?: boolean | undefined;
  symbols?: boolean | undefined;
  symbolSet?: string | undefined;
  excludeAmbiguous?: boolean | undefined;
  requireEachClass?: boolean | undefined;
};

export type HumanInputSecretSaveTo = "user" | "task" | "workspace";

/** A secret question's spec; the value is saved to a vault, never to the response. */
export type HumanInputSecretSpec = {
  item: string;
  field?: string | undefined;
  fieldKind?: "concealed" | "totp" | "text" | undefined;
  itemType?: "login" | "api_key" | "note" | "card" | "identity" | "ssh_key" | undefined;
  username?: { prompt: string; value?: string | null | undefined } | null | undefined;
  website?: string | null | undefined;
  looksLike?: string | null | undefined;
  pattern?: string | null | undefined;
  saveTo?: HumanInputSecretSaveTo | undefined;
  vault?: string | null | undefined;
  allowGenerate?: boolean | undefined;
  generate?: GeneratePasswordSpec | null | undefined;
  autocomplete?: "current-password" | "new-password" | "one-time-code" | "off" | undefined;
};

/** Write-only secret value for one secret question: exactly one of `value` or `generate`. */
export type HumanInputSecretAnswer = {
  questionId: string;
  value?: string | undefined;
  generate?: GeneratePasswordSpec | undefined;
  username?: string | undefined;
  saveTo: HumanInputSecretSaveTo;
  vaultId?: string | undefined;
};

/** What the agent and timeline see for an answered secret question. */
export type HumanInputSecretAnswerResult = {
  reference: string;
  username: string | null;
  vaultName: string;
  itemName: string;
  saveTo: HumanInputSecretSaveTo;
};

export type HumanInputOption = {
  id: string;
  label: string;
  description?: string | null | undefined;
  /** The agent's suggestion; mark it, never pre-select it. */
  recommended?: boolean | null | undefined;
  /** A short sample of what the option produces, shown as-is (monospace). */
  preview?: string | null | undefined;
};

export type SkillReviewReference = {
  removalOperationId?: string | undefined;
  sourceOperationId: string;
  skillId: string;
  revisionId: string;
  expectedRevisionId: string | null;
  expectedScopeVersion: number;
};

export type HumanInputQuestion = {
  skillReview?: SkillReviewReference | null | undefined;
  id: string;
  kind: HumanInputQuestionKind;
  prompt: string;
  label?: string | null | undefined;
  helpText?: string | null | undefined;
  options: HumanInputOption[];
  /** Required exactly when `kind` is "secret"; null otherwise. */
  secret?: HumanInputSecretSpec | null | undefined;
  required: boolean;
  /**
   * A yes/no decision: a single_select with exactly two options, the action
   * first and the way out second, answered with two buttons.
   */
  confirm?: boolean | null | undefined;
  allowOther: boolean;
  validation?:
    | {
        minSelections?: number | null | undefined;
        maxSelections?: number | null | undefined;
      }
    | null
    | undefined;
};

export type HumanInputAnswer = {
  questionId: string;
  values: string[];
  other?: string | null | undefined;
  /** Secret questions: the saved reference, never the value. */
  secret?: HumanInputSecretAnswerResult | undefined;
};

export type HumanInputResponse =
  | { outcome: "answered"; answers: HumanInputAnswer[] }
  /** `agentDecides`: the person chose "Let the agent decide". */
  | { outcome: "skipped"; agentDecides?: true | undefined }
  | { outcome: "expired" | "cancelled" };

export type SubmitHumanInputResponseRequest =
  | {
      outcome: "answered";
      answers: HumanInputAnswer[];
      /** Write-only secret values; never echoed in events or responses. */
      secretAnswers?: HumanInputSecretAnswer[] | undefined;
    }
  /**
   * `agentDecides`: "Let the agent decide". The asking agent makes its own best
   * choice; accepted even when the request does not allow an ordinary skip, but
   * never for secret questions, Skill reviews or secret approvals.
   */
  | { outcome: "skipped"; agentDecides?: true | undefined };

/**
 * The connected vault the reader chose for new secrets. Only me answers to
 * `questionIds` go there; an item their Private vault already has stays there.
 * `problem` says why it can't take them now; nothing is saved elsewhere instead.
 */
export type HumanInputNewSecretsVault = {
  name: string;
  questionIds: string[];
  problem: "not_available_here" | "not_in_chat_list" | "read_only" | "needs_sign_in" | null;
};

export type SessionHumanInputRequest = {
  id: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnGeneration: number;
  creationAttemptId: string;
  toolCallId: string;
  status: "pending" | "answered" | "skipped" | "expired" | "cancelled";
  /**
   * `secret_use_approval`: Opengeni's own approval card for a blocked secret
   * use, answerable after its turn ends. Absent from older servers, meaning
   * `tool_call`.
   */
  origin?: "tool_call" | "secret_use_approval" | undefined;
  questions: HumanInputQuestion[];
  /** Allowed destinations for a pending secret answer under this reader's authority. */
  secretSaveTargets?: HumanInputSecretSaveTo[] | undefined;
  /** Where this reader's Only me answers go, when they chose a connected vault for new secrets. */
  newSecretsVault?: HumanInputNewSecretsVault | undefined;
  allowSkip: boolean;
  response: HumanInputResponse | null;
  respondedBy: string | null;
  respondedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
};
