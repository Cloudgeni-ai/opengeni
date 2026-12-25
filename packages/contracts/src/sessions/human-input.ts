import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { defineSkillContractSchema } from "../installed-skills/session-skills";
import type { McpElicitationApprovalRequest } from "../mcp-elicitation";
import {
  DECISION_CARD_BECAUSE_MAX_CHARS,
  DecisionCardPriority,
} from "../notifications/decision-cards";
import { GeneratePasswordSpec } from "../secret-generator";
import { SkillReviewReference, skillReviewHumanInput } from "../skills";
import { SECRET_SAVE_TO, VaultFieldName, VaultName } from "../vaults";
import { stableJson } from "./resource-merging";

// Generic, host-neutral structured human input. One model tool call creates one
// request containing one or more questions; the durable response resumes that
// exact call. This is deliberately distinct from tool approval: an answer,
// skip, or expiry is structured tool output, never an approve/reject decision.
export const HumanInputQuestionKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["text", "single_select", "multi_select", "secret"]),
);

export type HumanInputQuestionKind = z.infer<typeof HumanInputQuestionKind>;

/**
 * A secret question (`kind: "secret"`). The value is written to a hosted
 * vault atomically with the response and never stored in events or the
 * response; the agent receives a reference instead (D8).
 */
export const HumanInputSecretSpec = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      item: VaultName,
      field: VaultFieldName.default("password"),
      fieldKind: z.enum(["concealed", "totp", "text"]).default("concealed"),
      itemType: z
        .enum(["login", "api_key", "note", "card", "identity", "ssh_key"])
        .default("login"),
      username: z
        .object({ prompt: z.string().max(200), value: z.string().max(512).nullable().optional() })
        .strict()
        .nullable()
        .optional(),
      website: z.string().max(2_048).nullable().optional(),
      looksLike: z.string().max(80).nullable().optional(),
      /** Soft client-side warning only. */
      pattern: z.string().max(200).nullable().optional(),
      saveTo: z.enum(["user", "task", "workspace"]).default("user"),
      /** Hosted vault in the saveTo scope (Q-05). */
      vault: VaultName.nullable().optional(),
      allowGenerate: primitives.boolean.default(false),
      generate: GeneratePasswordSpec.nullable().optional(),
      autocomplete: z
        .enum(["current-password", "new-password", "one-time-code", "off"])
        .default("current-password"),
    })
    .strict(),
);

export type HumanInputSecretSpec = z.infer<typeof HumanInputSecretSpec>;

/** Write-only: submitted with an answered response, stripped before any event is built. */
export const HumanInputSecretAnswer = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      questionId: primitives.string,
      value: z.string().max(65_536).optional(),
      generate: GeneratePasswordSpec.optional(),
      username: z.string().max(512).optional(),
      saveTo: z.enum(["user", "task", "workspace"]),
      vaultId: primitives.optionalUuid,
    })
    .strict()
    .refine((answer) => (answer.value === undefined) !== (answer.generate === undefined), {
      message: "value xor generate",
    }),
);

export type HumanInputSecretAnswer = z.infer<typeof HumanInputSecretAnswer>;

/** What the agent and the timeline see for an answered secret question. */
export const HumanInputSecretAnswerResult = /* @__PURE__ */ defineSchema(() =>
  z.object({
    reference: primitives.string,
    username: primitives.nullableString,
    vaultName: primitives.string,
    itemName: primitives.string,
    saveTo: z.enum(["user", "task", "workspace"]),
  }),
);

export type HumanInputSecretAnswerResult = z.infer<typeof HumanInputSecretAnswerResult>;

export const HumanInputOption = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: z.string().min(1).max(64),
    label: z.string().min(1).max(256),
    description: z.string().max(2048).nullable().optional(),
    /** The agent's suggestion; surfaces mark it, never pre-select it. */
    recommended: primitives.boolean.nullable().optional(),
    /** A short sample of what the option produces, shown as-is (monospace). */
    preview: z.string().max(2048).nullable().optional(),
  }),
);

export type HumanInputOption = z.infer<typeof HumanInputOption>;

/**
 * Optional parts of a human-input question. The full contract (every feature)
 * is `HumanInputQuestion`; the runtime leaves out what a turn cannot offer.
 */
export type HumanInputQuestionFeatures = {
  /** The `secret` kind and its secret spec (the secrets capability). */
  secrets: boolean;
  /** The `skillReview` reference (Skill management reviews). */
  skillReview: boolean;
  /** The request's `priority`, where the chat's agent posts decision cards. */
  decisionCards?: boolean;
};

function refineHumanInputQuestion(
  question: {
    kind: string;
    options: Array<{ id: string }>;
    secret?: unknown;
    confirm?: boolean | null | undefined;
    allowOther: boolean;
    validation?:
      | { minSelections?: number | null | undefined; maxSelections?: number | null | undefined }
      | null
      | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  const optionIds = new Set(question.options.map((option) => option.id));
  if (optionIds.size !== question.options.length) {
    ctx.addIssue({
      code: "custom",
      path: ["options"],
      message: "option ids must be unique",
    });
  }
  if (question.kind === "secret") {
    if (question.secret == null) {
      ctx.addIssue({
        code: "custom",
        path: ["secret"],
        message: "secret questions require a secret spec",
      });
    }
    // Options and Other mean nothing for a secret. Strict tool schemas make
    // models send them anyway, so they are tolerated here and dropped when
    // the request is persisted (`normalizeSecretQuestion`), never failing
    // the turn.
  } else if (question.secret != null) {
    ctx.addIssue({
      code: "custom",
      path: ["secret"],
      message: "only secret questions take a secret spec",
    });
  }
  if (question.kind === "secret") {
    // Validated above.
  } else if (question.kind === "text") {
    if (question.options.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["options"],
        message: "text questions cannot have options",
      });
    }
    if (question.allowOther) {
      ctx.addIssue({
        code: "custom",
        path: ["allowOther"],
        message: "text questions do not use Other",
      });
    }
  } else if (question.options.length === 0) {
    ctx.addIssue({
      code: "custom",
      path: ["options"],
      message: "select questions require options",
    });
  }
  if (
    question.confirm === true &&
    (question.kind !== "single_select" || question.options.length !== 2)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["confirm"],
      message: "confirm questions are single_select with exactly two options",
    });
  }
  const validation = question.validation;
  if (
    validation?.minSelections != null &&
    validation?.maxSelections != null &&
    validation.minSelections > validation.maxSelections
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["validation"],
      message: "minSelections exceeds maxSelections",
    });
  }
}

function humanInputQuestionShape() {
  return {
    id: z.string().min(1).max(64),
    kind: HumanInputQuestionKind,
    prompt: z.string().min(1).max(4096),
    label: z.string().min(1).max(128).nullable().optional(),
    helpText: z.string().max(2048).nullable().optional(),
    // Strict model tool schemas encode an absent optional object as null.
    // A real review reference still requires every authority-bearing field.
    skillReview: SkillReviewReference.nullable().optional(),
    options: z.array(HumanInputOption).max(20).default([]),
    /** Required exactly when `kind` is "secret"; null otherwise (strict tool schemas). */
    secret: HumanInputSecretSpec.nullable().optional(),
    required: primitives.boolean.default(true),
    /**
     * A yes/no decision: a single_select with exactly two options, the
     * action first and the way out second, answered with two buttons in the
     * agent's own words. Hosts that predate it show the two options.
     */
    confirm: primitives.boolean.nullable().optional(),
    // Retained on the wire for older hosts. Opengeni's stock runtime and
    // surfaces always expose Other for choice questions, including requests
    // that were persisted before that became the default behavior.
    allowOther: primitives.boolean.default(false),
    // Selection bounds only — agents invent useless text char mins/maxes.
    // Answer strings stay platform-capped on HumanInputAnswer (~8192).
    validation: z
      .object({
        minSelections: z.number().int().nonnegative().max(20).nullable().optional(),
        maxSelections: z.number().int().positive().max(20).nullable().optional(),
      })
      .nullable()
      .optional(),
  };
}

export const HumanInputQuestion = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object(humanInputQuestionShape()).superRefine(refineHumanInputQuestion),
);

export type HumanInputQuestion = z.infer<typeof HumanInputQuestion>;

/** Only known presentation wire differences are equivalent. This is not
 * authorization: response admission still binds the immutable source receipt.
 * Compare original keys as well as parsed values so unknown fields cannot be
 * hidden by Zod's ordinary object projection during a pending-card re-freeze. */
export function canonicalSkillReviewQuestion(
  question: HumanInputQuestion,
): HumanInputQuestion | null {
  if (
    !HumanInputQuestion.safeParse(question).success ||
    !SkillReviewReference.strict().safeParse(question.skillReview).success
  )
    return null;
  const canonical = skillReviewHumanInput(question.skillReview!).questions[0]!;
  // Strict tool schemas send an absent `confirm` as false and `secret` as null.
  const { confirm: _confirm, secret: _secret, ...withoutConfirm } = question;
  const normalized = {
    ...(question.confirm ? { ...withoutConfirm, confirm: question.confirm } : withoutConfirm),
    ...(question.secret != null ? { secret: question.secret } : {}),
    allowOther: false,
    options: question.options.map((option) => {
      // Strict tool schemas send absent optional fields as null (or false).
      const { description, recommended: _recommended, preview: _preview, ...rest } = option;
      return {
        ...rest,
        ...(description != null ? { description } : {}),
        ...(option.recommended ? { recommended: true } : {}),
        ...(option.preview != null ? { preview: option.preview } : {}),
      };
    }),
  };
  if (
    normalized.validation == null ||
    (Object.keys(normalized.validation).every((key) =>
      ["minSelections", "maxSelections"].includes(key),
    ) &&
      normalized.validation.minSelections == null &&
      normalized.validation.maxSelections == null)
  ) {
    delete normalized.validation;
  }
  return stableJson(normalized) === stableJson(canonical) ? canonical : null;
}

export const HumanInputRequestStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["pending", "answered", "skipped", "expired", "cancelled"]),
);

export type HumanInputRequestStatus = z.infer<typeof HumanInputRequestStatus>;

export const RequestHumanInputToolInput = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    questions: z.array(HumanInputQuestion).min(1).max(20),
    allowSkip: primitives.boolean.default(false),
    expiresInSeconds: primitives.positiveInteger
      .max(30 * 24 * 60 * 60)
      .nullable()
      .optional(),
    /** Where it stands in the person's stack of decision cards, when that is on. */
    priority: z
      .object({
        level: DecisionCardPriority,
        because: z.string().trim().min(1).max(DECISION_CARD_BECAUSE_MAX_CHARS),
      })
      .nullable()
      .optional()
      .describe(
        "Omit for 3, work stands still. 5: something is being lost or is broken right now. 4: after today it costs money, a deadline or a promise. 1 or 2: it can wait. because is for them to read.",
      ),
  }),
);

export type RequestHumanInputToolInput = z.infer<typeof RequestHumanInputToolInput>;

/** Secret questions never carry options or Other; drop what a model sent. */
export function normalizeSecretQuestion<
  T extends { kind: string; options: unknown[]; allowOther: boolean },
>(question: T): T {
  return question.kind === "secret" ? { ...question, options: [], allowOther: false } : question;
}

export const HumanInputAnswer = /* @__PURE__ */ defineSchema(() =>
  z.object({
    questionId: z.string().min(1).max(64),
    values: z.array(z.string().max(8192)).max(20),
    other: z.string().max(8192).nullable().optional(),
    /** Secret questions: the saved reference, never the value. */
    secret: HumanInputSecretAnswerResult.optional(),
  }),
);

export type HumanInputAnswer = z.infer<typeof HumanInputAnswer>;

/**
 * `agentDecides` on a skipped response records "Let the agent decide": the
 * asking agent proceeds with its own best choice and says what it chose. It is
 * accepted even when the request does not allow an ordinary skip, but never
 * for secret questions, Skill reviews or secret-use approvals.
 */
const SkippedHumanInputResponse = () =>
  z.object({
    outcome: z.literal("skipped"),
    agentDecides: z.literal(true).optional(),
  });

export const HumanInputResponse = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("outcome", [
    z.object({
      outcome: z.literal("answered"),
      answers: z.array(HumanInputAnswer).max(20),
    }),
    SkippedHumanInputResponse(),
    z.object({ outcome: z.literal("expired") }),
    z.object({ outcome: z.literal("cancelled") }),
  ]),
);

export type HumanInputResponse = z.infer<typeof HumanInputResponse>;

export const SubmitHumanInputResponseRequest = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("outcome", [
    z.object({
      outcome: z.literal("answered"),
      answers: z.array(HumanInputAnswer).max(20),
      /** Write-only secret values; the API strips them before building any event. */
      secretAnswers: z.array(HumanInputSecretAnswer).max(20).optional(),
    }),
    SkippedHumanInputResponse(),
  ]),
);

export type SubmitHumanInputResponseRequest = z.infer<typeof SubmitHumanInputResponseRequest>;

/**
 * The connected vault the reader chose for new secrets. Only me answers to
 * `questionIds` go there; an item their Private vault already has stays there.
 * `problem` says why it can't take them now; nothing is saved elsewhere instead.
 */
export const HumanInputNewSecretsVault = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: primitives.string,
    questionIds: z.array(z.string().min(1).max(64)).max(20),
    problem: z
      .enum(["not_available_here", "not_in_chat_list", "read_only", "needs_sign_in"])
      .nullable(),
  }),
);

export type HumanInputNewSecretsVault = z.infer<typeof HumanInputNewSecretsVault>;

/** `details.code` of a refused answer whose message is written for the person who typed it. */
export const SECRET_ANSWER_NOT_SAVED_CODE = "secret_answer_not_saved";

export const SessionHumanInputRequest = /* @__PURE__ */ defineSkillContractSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    sessionId: primitives.uuid,
    turnId: primitives.uuid,
    turnGeneration: primitives.positiveInteger,
    creationAttemptId: primitives.uuid,
    toolCallId: z.string().min(1).max(1024),
    status: HumanInputRequestStatus,
    /**
     * `tool_call`: the agent asked with `request_human_input` and its turn
     * waits for the answer. `secret_use_approval`: Opengeni posted its own
     * approval card for a blocked secret use; the turn did not wait, the
     * card outlives it, and the answer reaches the agent as an update.
     * Absent from older servers, meaning `tool_call`.
     */
    origin: z.enum(["tool_call", "secret_use_approval"]).optional(),
    questions: z.array(HumanInputQuestion).min(1).max(20),
    /** Allowed destinations for a pending secret answer under this reader's authority. */
    secretSaveTargets: z.array(SECRET_SAVE_TO).optional(),
    /** Where this reader's Only me answers go, when they chose a connected vault for new secrets. */
    newSecretsVault: HumanInputNewSecretsVault.optional(),
    allowSkip: primitives.boolean,
    response: HumanInputResponse.nullable(),
    respondedBy: z.string().max(1024).nullable(),
    respondedAt: primitives.nullableString,
    expiresAt: primitives.nullableString,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type SessionHumanInputRequest = z.infer<typeof SessionHumanInputRequest>;

/**
 * Extract the stable approval identity used by both durable admission and
 * runtime resume. Serialized SDK interruptions may place it on the wrapper or
 * its raw item; malformed entries fail closed instead of inventing an id.
 */
export function approvalIdentifier(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const approval = value as Record<string, unknown>;
  const rawItem =
    approval.rawItem && typeof approval.rawItem === "object"
      ? (approval.rawItem as Record<string, unknown>)
      : null;
  const candidate = rawItem?.callId ?? rawItem?.id ?? approval.id ?? approval.name;
  if (typeof candidate !== "string" && typeof candidate !== "number") return null;
  return String(candidate);
}

/**
 * Stable public fields on every `session.requiresAction` approval entry.
 * `id` is exactly the `approvalId` that `user.approvalDecision` accepts (the
 * tool call id); `name` is the model-visible tool name. Producers add these on
 * top of their historical fields (`rawItem` on a turn's first pause, `raw` on
 * later pauses), which stay for compatibility.
 */
export type SessionApprovalRequestPublicFields = {
  id: string;
  name: string;
  arguments: unknown;
  /**
   * Present when an MCP server asked the person a question in the middle of
   * this call (form elicitation). Approving answers it; see `content` on
   * `user.approvalDecision`.
   */
  elicitation?: McpElicitationApprovalRequest;
};

export function withPublicApprovalFields<T>(
  value: T,
): T | (T & SessionApprovalRequestPublicFields) {
  const id = approvalIdentifier(value);
  if (id === null || !value || typeof value !== "object") return value;
  const approval = value as Record<string, unknown>;
  const nested = [approval.rawItem, approval.raw].filter(
    (candidate): candidate is Record<string, unknown> =>
      Boolean(candidate) && typeof candidate === "object" && !Array.isArray(candidate),
  );
  const name = [approval.name, approval.toolName, ...nested.map((item) => item.name)].find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  );
  const args =
    approval.arguments !== undefined
      ? approval.arguments
      : (nested.find((item) => item.arguments !== undefined)?.arguments ?? null);
  return { ...value, id, name: name ?? "tool", arguments: args };
}
