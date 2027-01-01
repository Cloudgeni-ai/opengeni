import type { AttemptToolEnvironment } from "@opengeni/codemode";
import {
  type AttemptToolCall,
  type SessionEvent,
  withPublicApprovalFields,
} from "@opengeni/contracts";
import type { ApprovedConnectorActionWait } from "@opengeni/db";
import {
  ConnectorActionExecutionError,
  type ConnectorActionPolicyHooks,
  type ConnectorActionPolicyPreparation,
  type ConnectorActionToolCall,
  connectorActionBlockedMessage,
  prefixedMcpToolName,
  withMcpToolDisplayMetadata,
} from "@opengeni/runtime";
import { withApprovalDisplayTitle } from "./approval-display-title";
import { type SafeErrorDiagnostic, safeErrorDiagnostic } from "./errors/diagnostics";

type Outcome = "sent" | "not_sent" | "unknown";

/** The durable side, bound to one attempt (packages/db, connector-action-waits). */
export type WaitingEmailLedger = {
  /** Let it wait and ask the person. False where the call must hold the turn. */
  open: (requestId: string, call: ConnectorActionToolCall) => Promise<boolean>;
  list: () => Promise<{ ready: ApprovedConnectorActionWait[]; lost: string[] }>;
  begin: (requestId: string) => Promise<ApprovedConnectorActionWait | null>;
  finish: (input: {
    requestId: string;
    state: Outcome;
    detail?: string;
  }) => Promise<SessionEvent[]>;
};

const ACCOUNT_CHANGED =
  "The account this email was written for isn't the one this chat uses now, so it was not sent.";
const TOOL_GONE =
  "The email account or its sending tool isn't available in this chat now, so it was not sent.";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The approval as a pause for the same call names it. */
export function waitingEmailApproval(
  servers: Parameters<typeof withMcpToolDisplayMetadata>[0],
  call: ConnectorActionToolCall,
): unknown {
  const name = prefixedMcpToolName(call.serverId, call.toolName);
  return withPublicApprovalFields(
    withApprovalDisplayTitle(
      withMcpToolDisplayMetadata(servers, {
        name,
        rawItem: {
          type: "function_call",
          callId: call.approvalId,
          name,
          arguments: JSON.stringify(call.arguments),
        },
      }),
    ),
  );
}

/** What the provider answered when it refused, in its own words. */
function refusal(result: unknown): string | undefined {
  const answer = result as { isError?: boolean; content?: unknown } | null;
  if (answer?.isError !== true || !Array.isArray(answer.content)) return undefined;
  const text = answer.content
    .flatMap((part: { type?: string; text?: string }) =>
      part.type === "text" && part.text ? [part.text] : [],
    )
    .join("\n");
  return text || undefined;
}

/**
 * Emails that wait for a person without holding the turn
 * (docs/decision-cards.md, "Approvals and email"): lets a model's email wait,
 * and sends the saved, approved version through this attempt's own tools.
 */
export function createWaitingEmails(input: {
  ledger: WaitingEmailLedger;
  /** Whether a person can find and decide the email here, without the turn. */
  available: () => Promise<boolean>;
  /** This attempt's tools, once prepared. */
  environment: () => Promise<AttemptToolEnvironment | null | undefined>;
  subjectId: string;
  signal?: AbortSignal | undefined;
  publish: (events: SessionEvent[]) => Promise<void>;
  warn: (
    message: string,
    attributes: SafeErrorDiagnostic & { requestId?: string; state?: string },
  ) => void;
}) {
  const { ledger } = input;
  /** The emails being sent right now, by request id: each is its call's own operation id. */
  const sending = new Map<
    string,
    { email: ApprovedConnectorActionWait; begun: boolean; outcome?: Outcome }
  >();

  const withWaitingEmails = (policy: ConnectorActionPolicyHooks): ConnectorActionPolicyHooks => {
    const check = async (
      call: ConnectorActionToolCall,
      requestId: string,
      email: ApprovedConnectorActionWait,
    ): Promise<ConnectorActionPolicyPreparation> => {
      if (call.connectionId !== email.connectionId) {
        throw new ConnectorActionExecutionError(ACCOUNT_CHANGED, "not_executed");
      }
      // A rule that blocks the tool now wins over an earlier approval.
      const now = await (policy.preview ?? policy.prepare)(call);
      if (now.managed && now.decision === "block") {
        throw new ConnectorActionExecutionError(
          connectorActionBlockedMessage(now.agentRule),
          "not_executed",
        );
      }
      return { managed: true, decision: "ask", requestId, approvalStatus: "approved" };
    };
    return {
      ...policy,
      preview: async (call) => {
        const current = sending.get(call.approvalId);
        if (current) return await check(call, call.approvalId, current.email);
        return await (policy.preview ?? policy.prepare)(call);
      },
      prepare: async (call) => {
        const current = sending.get(call.approvalId);
        if (current) return await check(call, call.approvalId, current.email);
        return await policy.prepare(call);
      },
      waitsWithoutTurn: async (call, requestId) =>
        call.reviewContext?.kind === "gmail" &&
        (await input.available()) &&
        (await ledger.open(requestId, call)),
      approvedEdits: async (call) => {
        const current = sending.get(call.approvalId);
        if (current) return current.email.approvedEdits;
        return (await policy.approvedEdits?.(call)) ?? null;
      },
      begin: async (call) => {
        const current = sending.get(call.approvalId);
        if (!current) return await policy.begin(call);
        const requestId = call.approvalId;
        const email = await ledger.begin(requestId);
        if (!email) {
          return { allowed: false, managed: true, requestId, reason: "already_executed" };
        }
        current.begun = true;
        return {
          allowed: true,
          managed: true,
          requestId,
          ...(email.reviewContext ? { reviewed: email.reviewContext } : {}),
          ...(email.approvedEdits ? { approvedEdits: email.approvedEdits } : {}),
        };
      },
      complete: async (settlement) => {
        const current = sending.get(settlement.requestId);
        if (!current) return await policy.complete(settlement);
        // Saved below, with what the provider answered.
        current.outcome =
          settlement.outcome === "completed"
            ? "sent"
            : settlement.outcome === "not_executed"
              ? "not_sent"
              : "unknown";
      },
    };
  };

  const finish = async (requestId: string, state: Outcome, detail?: string): Promise<boolean> => {
    try {
      const events = await ledger.finish({ requestId, state, ...(detail ? { detail } : {}) });
      await input.publish(events);
      return events.length > 0;
    } catch (error) {
      // It stays begun, so a later attempt reports it as unknown; it is never sent again.
      input.warn("Waiting email outcome was not saved", {
        requestId,
        state,
        ...safeErrorDiagnostic(error),
      });
      return false;
    }
  };

  /** Settle an email this attempt can't send. Skipped when another one took it. */
  const refuse = async (email: ApprovedConnectorActionWait, detail: string) =>
    (await ledger.begin(email.requestId)) !== null &&
    (await finish(email.requestId, "not_sent", detail));

  const send = async (
    email: ApprovedConnectorActionWait,
    environment: AttemptToolEnvironment | null | undefined,
  ): Promise<boolean> => {
    const { requestId } = email;
    const entry = environment?.catalog.entries.find(
      ({ identity }) =>
        identity.serverId === email.serverId && identity.toolName === email.toolName,
    );
    if (!environment || !entry) {
      // Another person's turn may run without this account. The turn that
      // brings the decision runs with it, so only that one gives up.
      return email.announced ? await refuse(email, TOOL_GONE) : false;
    }
    const current: NonNullable<ReturnType<typeof sending.get>> = { email, begun: false };
    sending.set(requestId, current);
    let detail: string | undefined;
    try {
      const call = await environment.prepareCall(
        {
          operationId: requestId,
          catalogDigest: environment.catalog.digest,
          identity: entry.identity,
          arguments: email.arguments as AttemptToolCall["arguments"],
          caller: { kind: "codemode", subjectId: input.subjectId },
        },
        input.signal ? { signal: input.signal } : {},
      );
      detail = refusal(await call.execute());
    } catch (error) {
      detail = message(error);
    } finally {
      sending.delete(requestId);
    }
    if (current.begun) return await finish(requestId, current.outcome ?? "unknown", detail);
    // Stopped before anything was taken: the next turn sends it.
    if (input.signal?.aborted) return false;
    if (detail === ACCOUNT_CHANGED && !email.announced) return false;
    return await refuse(email, detail ?? "It could not be sent.");
  };

  const sendAll = async (): Promise<boolean> => {
    let news = false;
    try {
      const { ready, lost } = await ledger.list();
      for (const requestId of lost) news = (await finish(requestId, "unknown")) || news;
      if (ready.length === 0) return news;
      const environment = await input.environment();
      for (const email of ready) {
        if (input.signal?.aborted) break;
        news = (await send(email, environment)) || news;
      }
    } catch (error) {
      // Nothing was taken, or it was and is reported as unknown later: the
      // chat itself goes on.
      input.warn("Approved emails were not sent yet", safeErrorDiagnostic(error));
    }
    return news;
  };
  // One look at a time: two would send under the same operation id.
  let looking: Promise<boolean> | undefined;

  return {
    withWaitingEmails,
    /** Send what was approved since the last look. True when the agent has news to read. */
    sendApproved: (): Promise<boolean> =>
      (looking ??= sendAll().finally(() => {
        looking = undefined;
      })),
  };
}

export type WaitingEmails = ReturnType<typeof createWaitingEmails>;
