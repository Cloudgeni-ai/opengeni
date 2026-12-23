import type { Settings } from "@opengeni/config";
import type {
  RunAgentTurnInput,
  RunAgentTurnResult,
  TurnActivityServices as ActivityServices,
} from "../../types";
import type { createTurnCredentialLeases } from "../credential-leases";
import type { createTurnHistorySink } from "../history-sink";
import type {
  AttemptIdentityState,
  BillingState,
  EventingState,
  ProviderTurnState,
  TurnControlState,
} from "../turn-context";

export type TurnFailureDeps = {
  error: unknown;
  input: RunAgentTurnInput;
  settings: Settings;
  db: ActivityServices["db"];
  bus: ActivityServices["bus"];
  observability: ActivityServices["observability"];
  wakeSessionWorkflow: ActivityServices["wakeSessionWorkflow"];
  /** Typed capacity-wake signals of core waiters (a refusal's joined observations may wake them). */
  signalCodexCapacityWorkflow?: ActivityServices["signalCodexCapacityWorkflow"];
  cancellationSignal: AbortSignal | undefined;
  sandboxRotationController: AbortController;
  noteCancellationRequested: () => void;
  codexWorkspaceKey: string;
  control: TurnControlState;
  attempt: AttemptIdentityState;
  billingState: BillingState;
  eventing: EventingState;
  providerTurn: ProviderTurnState;
  leases: ReturnType<typeof createTurnCredentialLeases>;
  historySink: ReturnType<typeof createTurnHistorySink>;
  claimedResult: (
    result: Omit<
      Extract<RunAgentTurnResult, { status: Exclude<RunAgentTurnResult["status"], "unclaimed"> }>,
      "turnId" | "attemptId"
    >,
  ) => RunAgentTurnResult;
  flushRuntimeBatcher: () => Promise<void>;
  acknowledgeLostAttemptOwnership: () => void;
  acknowledgeRecoveryQuiescence: () => void;
};

export type CodexDefinitiveFailureDisposition = "failover" | "wait" | "terminal";
