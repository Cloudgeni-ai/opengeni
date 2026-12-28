/**
 * Secret resolver contract (design §10B.1.3). Types live here; the hosted
 * implementation is `createSecretResolver` in `@opengeni/core` and a static
 * stub is `createStaticSecretResolver` in `@opengeni/vaults/testing`.
 *
 * Invariants: a call resolves all of its references or fails before
 * dispatch (I2); plaintext only ever lives in `ResolvedSecretValue.material`
 * and in delivery locals (I1); TOTP codes are computed at dispatch (I4).
 */
import type { RequestHumanInputToolInput } from "./sessions/human-input";
import { parseSecretReference, secretNameKey, type SecretReference } from "./secret-references";
import { totpCodeAtDispatch, type SecretClock, type TotpParams } from "./secret-totp";
import type { VaultFieldKind, VaultSource } from "./vaults";

export type SecretPrincipal =
  | {
      kind: "attempt";
      accountId: string;
      workspaceId: string;
      sessionId: string;
      turnId: string;
      attemptId: string;
      executionGeneration: number;
    }
  | {
      kind: "site_viewer";
      accountId: string;
      workspaceId: string;
      subjectId: string;
      siteId: string;
      siteVersion: string;
    }
  | {
      kind: "human";
      accountId: string;
      workspaceId: string;
      subjectId: string;
      verifiedHuman: boolean;
      viaApiKey: boolean;
    }
  /**
   * A shared service connection's own authority: workspace and organization
   * vaults that reach the workspace, never an Only me vault or a task vault,
   * and no person to ask. `connectionId` is the workspace-owned connection
   * the key is for; null only while an admin sets one up.
   */
  | {
      kind: "service_connection";
      accountId: string;
      workspaceId: string;
      connectionId: string | null;
    };

export const SECRET_USE_SURFACES = [
  "shell",
  "stdin",
  "file_write",
  "secretfile",
  "view_image",
  "run_on",
  "mcp",
  "codemode",
  "site",
  "browser",
  "desktop",
  "human_reveal",
] as const;
export type SecretUseSurface = (typeof SECRET_USE_SURFACES)[number];
export interface SecretUseContext {
  surface: SecretUseSurface;
  toolName: string;
  operationId?: string;
  sourceCallId?: string;
  /**
   * Where the value goes, for a person approving the use: a page's host, a
   * machine or a connector name. Never a value.
   */
  destination?: string;
  /**
   * Looks the destination up when it costs a round trip (a browser page's
   * host). Called only when a use must ask for approval; failures are ignored.
   */
  lookupDestination?: () => Promise<string | null>;
  /**
   * Who and what caused a use when the principal isn't a person (a shared
   * service connection): recorded on the audit entry only, never authority.
   */
  onBehalfOf?: { subjectId?: string; sessionId?: string; turnId?: string };
}

export type SecretMaterial =
  | { type: "text"; value: string }
  /** File fields. */
  | { type: "bytes"; value: Uint8Array }
  /** The code is computed at dispatch (I4). */
  | { type: "totp"; params: TotpParams };

export interface ResolvedSecretValue {
  /** `referenceKey(reference)` */
  key: string;
  reference: SecretReference;
  source: VaultSource;
  vaultId: string;
  vaultName: string;
  itemId: string;
  itemName: string;
  fieldId: string | null;
  fieldName: string;
  /** The field's kind when the vault reports it. */
  fieldKind?: VaultFieldKind | null;
  version: number | null;
  material: SecretMaterial;
}

export interface SecretResolver {
  readonly principal: SecretPrincipal;
  /** false when agent.capabilities.secrets is off: adapters must pass references through literally (Q-35). */
  readonly enabled: boolean;
  /** All-or-nothing (I2). Throws SecretReferenceError. Keys are referenceKey(ref). */
  resolve(
    refs: readonly SecretReference[],
    use: SecretUseContext,
  ): Promise<Map<string, ResolvedSecretValue>>;
}

export const SECRET_REFERENCE_FAILURE_CODES = [
  "invalid_reference",
  "not_found",
  "ambiguous",
  "denied",
  "no_primary_field",
  "provider_unavailable",
  "provider_rate_limited",
  "provider_auth_expired",
  "too_large",
  "binary_value",
  "unsupported_shell",
  "secretfile_not_allowed",
  "approval_required",
] as const;
export type SecretReferenceFailureCode = (typeof SECRET_REFERENCE_FAILURE_CODES)[number];

export interface SecretReferenceFailure {
  raw: string;
  code: SecretReferenceFailureCode;
  message: string;
  /** ambiguous: ready references to choose from (Q-49). */
  candidates?: string[];
  /** provider_rate_limited: this turn's own request limit, not the provider's. */
  attemptLimit?: number;
}

export const SECRET_REFERENCE_ERROR_CODE = "secret_reference_error" as const;

/**
 * approval_required: the stored request for the blocked use, and whether
 * Opengeni itself asked the person (the host's card in the chat, their inbox
 * and a phone notification). Their answer reaches the agent as a
 * `secret_use_approval_decided` update; the agent never relays the card.
 */
export type SecretUseApprovalAsk = {
  approvalId: string;
  /** False only when this run could no longer post in the chat (it was superseded). */
  asked: boolean;
};

function failureHint(
  failures: readonly SecretReferenceFailure[],
  askCard: RequestHumanInputToolInput | null,
  approval: SecretUseApprovalAsk | null,
): string {
  const hints: string[] = [];
  if (askCard !== null) {
    hints.push(
      failures.some((failure) => failure.code === "not_found")
        ? "Nothing was run. A secret is missing. If the reference was meant to stay literal text, in a file, a command or work it is passed on to, write it as \\{{secret:…}} and retry. Otherwise call request_human_input with askCard exactly as given, then retry with the returned references."
        : "Nothing was run. A secret is missing: call request_human_input with askCard exactly as given, then retry with the returned references.",
    );
  }
  if (approval?.asked === true) {
    hints.push(
      "Nothing was run. Opengeni has asked the person, in this chat and by notification, to allow this use of the secret; do not ask them yourself. Their answer reaches you as an update in this chat after this turn: if they allow it, retry the same call then; if they deny it, do not retry. Until then, continue with other work or end your turn.",
    );
  } else if (approval !== null) {
    hints.push(
      "Nothing was run. The person must allow each use of this secret, and this run could not ask them. Tell them the use is waiting for their approval.",
    );
  }
  if (failures.some((failure) => failure.code === "ambiguous")) {
    hints.push("Nothing was run. Retry with one of the candidate references.");
  }
  if (failures.some((failure) => failure.code === "invalid_reference")) {
    hints.push(
      "Nothing was run. Fix the reference syntax: {{secret:Item}}, {{secret:Item/field}}, {{secret:Vault/Item/field}}, {{secret:id:<uuid>}}, optional /otp and #previous. Write a reference meant as literal text, in files as well as commands, as \\{{secret:…}}.",
    );
  }
  if (hints.length === 0) hints.push("Nothing was run. See each failure's message.");
  return hints.join(" ");
}

/** Thrown by `SecretResolver.resolve` and by delivery adapters before dispatch. */
export class SecretReferenceError extends Error {
  readonly code = SECRET_REFERENCE_ERROR_CODE;
  readonly failures: SecretReferenceFailure[];
  readonly askCard: RequestHumanInputToolInput | null;
  /** approval_required: the request the person was asked to decide. */
  readonly approval: SecretUseApprovalAsk | null;

  constructor(
    failures: SecretReferenceFailure[],
    askCard: RequestHumanInputToolInput | null = null,
    approval: SecretUseApprovalAsk | null = null,
  ) {
    const first = failures[0];
    super(
      first === undefined
        ? "secret reference error"
        : `${first.code}: ${first.message}${failures.length > 1 ? ` (+${failures.length - 1} more)` : ""}`,
    );
    this.name = "SecretReferenceError";
    this.failures = failures;
    this.askCard = askCard;
    this.approval = approval;
  }

  /**
   * JSON string for tool output: {error, failures, askCard, hint}. A use that
   * needs approval is told in `hint` that the person was asked; the card
   * itself never passes through the agent. Never contains values.
   */
  toModelOutput(): string {
    return JSON.stringify({
      error: this.code,
      failures: this.failures.map((failure) => ({
        raw: failure.raw,
        code: failure.code,
        message: failure.message,
        ...(failure.candidates ? { candidates: failure.candidates } : {}),
      })),
      askCard: this.askCard,
      hint: failureHint(this.failures, this.askCard, this.approval),
    });
  }
}

export function isSecretReferenceError(error: unknown): error is SecretReferenceError {
  return (
    error instanceof SecretReferenceError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === SECRET_REFERENCE_ERROR_CODE &&
      Array.isArray((error as { failures?: unknown }).failures))
  );
}

/** Materialize at dispatch: text/bytes as-is; TOTP via totpCodeAtDispatch (waits when < 3 s remain). */
export async function secretValueAtDispatch(
  v: ResolvedSecretValue,
  clock?: SecretClock,
): Promise<string | Uint8Array> {
  switch (v.material.type) {
    case "text":
      return v.material.value;
    case "bytes":
      return v.material.value;
    case "totp":
      return (await totpCodeAtDispatch(v.material.params, clock)).code;
  }
}

const TEXT_FIELD_NAMES = new Set(["username", "user", "email", "login", "account"]);

/**
 * The ready-made ask card for `not_found` failures (§10B.1.3, D11): one
 * secret question per missing item. Path references name the item in their
 * last item segment (`Item`, `Item/field` read as Item/field, `Vault/Item/field`);
 * ID references cannot be asked for by name and are skipped. Returns null
 * when nothing can be asked. The model submits it unchanged.
 */
export function buildMissingSecretAskCard(
  failures: readonly SecretReferenceFailure[],
  ctx: { hasActingHuman: boolean },
): RequestHumanInputToolInput | null {
  const saveTo = ctx.hasActingHuman ? "user" : "workspace";
  const questions: RequestHumanInputToolInput["questions"] = [];
  const seen = new Set<string>();
  for (const failure of failures) {
    if (failure.code !== "not_found") continue;
    let reference: SecretReference;
    try {
      reference = parseSecretReference(failure.raw);
    } catch {
      continue;
    }
    if (reference.target.form !== "path") continue;
    const segments = reference.target.segments;
    const item = segments.length === 3 ? segments[1] : segments[0];
    const requestedField = segments.length === 3 ? segments[2] : segments[1];
    const totp = reference.otp && requestedField === undefined;
    const field = requestedField ?? (totp ? "totp" : "password");
    const key = `${secretNameKey(item)}/${secretNameKey(field)}`;
    if (seen.has(key) || questions.length >= 20) continue;
    seen.add(key);
    const fieldKind =
      totp || reference.otp
        ? "totp"
        : TEXT_FIELD_NAMES.has(secretNameKey(field))
          ? "text"
          : "concealed";
    const prompt =
      fieldKind === "totp"
        ? `Enter the two-factor setup key (or otpauth link) for ${item}. It is saved to a vault, never shown in chat.`
        : `Enter the ${field} for ${item}. It is saved to a vault, never shown in chat.`;
    questions.push({
      id: `secret_${questions.length + 1}`,
      kind: "secret",
      prompt,
      label: item.slice(0, 128),
      helpText: null,
      skillReview: null,
      options: [],
      required: true,
      allowOther: false,
      validation: null,
      secret: {
        item,
        field,
        fieldKind,
        itemType: "login",
        saveTo,
        allowGenerate: false,
        autocomplete: fieldKind === "concealed" ? "current-password" : "off",
      },
    });
  }
  if (questions.length === 0) return null;
  return { questions, allowSkip: true, expiresInSeconds: null };
}
