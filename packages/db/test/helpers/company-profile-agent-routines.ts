// Calls the live company-profile routines the way an agent attempt would. No agent tool offers them
// any more, but the SECURITY DEFINER functions stay in every database, so their rules stay tested.
import { createHash } from "node:crypto";
import {
  CompanyProfileContent,
  type CompanyProfileAgentHumanInputPrompt,
  type CompanyProfileMutationResponse,
  type CompanyProfileRevision,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  rawRows,
  withRlsContext,
  withSessionRlsActorContext,
  type Database,
} from "../../src/database";
import { getCompanyProfileRevision, listCompanyProfile } from "../../src/company-profile";
import { nestedPostgresSqlState } from "../../src/persistence-errors";

export type CompanyProfileAgentAttempt = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  agentSubjectId: string;
};

type ProposalRequest = { operationId: string; profile: CompanyProfileContent; reason: string };

type ConfirmRequest = {
  operationId: string;
  proposalReceiptId: string;
  humanInputRequestId: string;
};

export type ReviewRequiredReceipt = {
  status: "confirmation_required";
  operationId: string;
  proposalReceiptId: string;
  revision: CompanyProfileRevision;
  policyMode: "suggest";
  humanInput: CompanyProfileAgentHumanInputPrompt;
  confirmWith: "company_profile_confirm";
  replayed: boolean;
};

type AutomaticActivationReceipt = {
  status: "activated";
  operationId: string;
  proposalReceiptId: string;
  automaticActivationReceiptId: string;
  policyMode: "automatic";
  mutation: CompanyProfileMutationResponse;
  replayed: boolean;
};

type ConfirmationReceipt = {
  status: "activated";
  operationId: string;
  confirmationReceiptId: string;
  proposalReceiptId: string;
  humanInputRequestId: string;
  mutation: CompanyProfileMutationResponse;
  replayed: boolean;
};

class CompanyProfileAgentAdminError extends Error {
  readonly name = "CompanyProfileAgentAdminError";

  constructor(
    readonly code:
      | "authority_unavailable"
      | "policy_disabled"
      | "confirmation_unavailable"
      | "profile_conflict"
      | "operation_reused"
      | "invalid_operation",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

function canonicalProfileJson(value: unknown): string {
  const profile = CompanyProfileContent.parse(value);
  return JSON.stringify({
    identity: profile.identity,
    mission: profile.mission,
    products: profile.products.map(({ key, content }) => ({ key, content })),
    customers: profile.customers.map(({ key, content }) => ({ key, content })),
    goals: profile.goals.map(({ key, content }) => ({ key, content })),
    constraints: profile.constraints.map(({ key, content }) => ({ key, content })),
  });
}

function translate(error: unknown, stage: "propose" | "confirm"): never {
  const state = nestedPostgresSqlState(error);
  if (state === "42501") {
    throw new CompanyProfileAgentAdminError(
      stage === "confirm" ? "confirmation_unavailable" : "authority_unavailable",
      stage === "confirm"
        ? "The bound organization-administrator confirmation is unavailable or no longer valid."
        : "An exact live turn initiated by an active organization owner or admin is required.",
      { cause: error },
    );
  }
  if (state === "P1852") {
    throw new CompanyProfileAgentAdminError(
      "policy_disabled",
      "Agent-authored company-profile changes are disabled by organization policy.",
      { cause: error },
    );
  }
  if (state === "40001") {
    throw new CompanyProfileAgentAdminError(
      "profile_conflict",
      "The organization company profile changed after this proposal was prepared. Create a new proposal against the current profile.",
      { cause: error },
    );
  }
  if (state === "P1851" || state === "23505") {
    throw new CompanyProfileAgentAdminError(
      "operation_reused",
      "The company-profile operation id was already used for different input.",
      { cause: error },
    );
  }
  if (state === "22023" || state === "23514" || state === "55000") {
    throw new CompanyProfileAgentAdminError(
      "invalid_operation",
      "The company-profile administration request is invalid or no longer eligible.",
      { cause: error },
    );
  }
  throw error;
}

/** Deterministic UUID-shaped id for the activation stage of one proposal operation. */
export function derivedCompanyProfileAutomaticActivationOperationId(operationId: string): string {
  const bytes = createHash("sha256")
    .update(`company-profile-agent-admin:v1:${operationId}:automatic-activation`, "utf8")
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function withAgentAttemptContext<T>(
  db: Database,
  attempt: CompanyProfileAgentAttempt,
  fn: (scoped: Database) => Promise<T>,
): Promise<T> {
  return await withSessionRlsActorContext({ subjectId: attempt.agentSubjectId }, async () =>
    withRlsContext(
      db,
      { accountId: attempt.accountId, workspaceId: attempt.workspaceId },
      async (scoped) => {
        await scoped.execute(
          sql`select set_config('opengeni.principal_kind', 'agent_attempt', true)`,
        );
        return await fn(scoped);
      },
    ),
  );
}

/** What one activation event changed, read the way the profile page reads it. */
async function activationMutation(
  db: Database,
  attempt: CompanyProfileAgentAttempt,
  eventId: string,
): Promise<CompanyProfileMutationResponse> {
  const scope = { accountId: attempt.accountId, workspaceId: attempt.workspaceId };
  const inventory = await listCompanyProfile(db, { ...scope, limit: 50 });
  const event = inventory.activationEvents.find((candidate) => candidate.id === eventId);
  if (!event?.newRevision) throw new Error("Company-profile activation event is unavailable");
  const revision = await getCompanyProfileRevision(db, {
    ...scope,
    revisionId: event.newRevision.id,
  });
  return {
    revision,
    head: inventory.current?.revisionId === revision.id ? inventory.current : null,
    event,
  };
}

export async function proposeCompanyProfileForAgent(
  db: Database,
  raw: { attempt: CompanyProfileAgentAttempt; request: ProposalRequest },
): Promise<ReviewRequiredReceipt | AutomaticActivationReceipt> {
  const { attempt, request } = raw;
  const contentJson = canonicalProfileJson(request.profile);
  const contentHash = createHash("sha256").update(contentJson, "utf8").digest("hex");
  try {
    const result = await withAgentAttemptContext(db, attempt, async (scoped) => {
      const [row] = await rawRows<{
        receipt_id: string;
        revision_id: string;
        human_input: CompanyProfileAgentHumanInputPrompt;
        policy_mode: "suggest" | "automatic";
        automatic_activation_receipt_id: string | null;
        activation_event_id: string | null;
        replayed: boolean;
      }>(
        scoped,
        sql`select * from propose_company_profile_for_attempt_v2(
          ${attempt.accountId}::uuid,
          ${attempt.workspaceId}::uuid,
          ${attempt.sessionId}::uuid,
          ${attempt.turnId}::uuid,
          ${attempt.attemptId}::uuid,
          ${attempt.executionGeneration},
          ${request.operationId}::uuid,
          ${derivedCompanyProfileAutomaticActivationOperationId(request.operationId)}::uuid,
          ${contentJson},
          ${contentHash},
          ${request.reason}
        )`,
      );
      if (!row) throw new Error("Company-profile proposal returned no receipt");
      return row;
    });
    if (
      result.policy_mode === "automatic" &&
      result.automatic_activation_receipt_id &&
      result.activation_event_id
    ) {
      const mutation = await activationMutation(db, attempt, result.activation_event_id);
      return {
        status: "activated",
        operationId: request.operationId,
        proposalReceiptId: result.receipt_id,
        automaticActivationReceiptId: result.automatic_activation_receipt_id,
        policyMode: "automatic",
        mutation,
        replayed: result.replayed,
      };
    }
    if (result.policy_mode !== "suggest") {
      throw new Error("Company-profile proposal returned an incomplete automatic activation");
    }
    const revision = await getCompanyProfileRevision(db, {
      accountId: attempt.accountId,
      workspaceId: attempt.workspaceId,
      revisionId: result.revision_id,
    });
    return {
      status: "confirmation_required",
      operationId: request.operationId,
      proposalReceiptId: result.receipt_id,
      revision,
      policyMode: "suggest",
      humanInput: result.human_input,
      confirmWith: "company_profile_confirm",
      replayed: result.replayed,
    };
  } catch (error) {
    translate(error, "propose");
  }
}

export async function confirmCompanyProfileForAgent(
  db: Database,
  raw: { attempt: CompanyProfileAgentAttempt; request: ConfirmRequest },
): Promise<ConfirmationReceipt> {
  const { attempt, request } = raw;
  try {
    const result = await withAgentAttemptContext(db, attempt, async (scoped) => {
      const [row] = await rawRows<{
        receipt_id: string;
        activation_event_id: string;
        replayed: boolean;
      }>(
        scoped,
        sql`select * from confirm_company_profile_for_attempt(
          ${attempt.accountId}::uuid,
          ${attempt.workspaceId}::uuid,
          ${attempt.sessionId}::uuid,
          ${attempt.turnId}::uuid,
          ${attempt.attemptId}::uuid,
          ${attempt.executionGeneration},
          ${request.operationId}::uuid,
          ${request.proposalReceiptId}::uuid,
          ${request.humanInputRequestId}::uuid
        )`,
      );
      if (!row) throw new Error("Company-profile confirmation returned no receipt");
      return row;
    });
    const mutation = await activationMutation(db, attempt, result.activation_event_id);
    return {
      status: "activated",
      operationId: request.operationId,
      confirmationReceiptId: result.receipt_id,
      proposalReceiptId: request.proposalReceiptId,
      humanInputRequestId: request.humanInputRequestId,
      mutation,
      replayed: result.replayed,
    };
  } catch (error) {
    translate(error, "confirm");
  }
}
