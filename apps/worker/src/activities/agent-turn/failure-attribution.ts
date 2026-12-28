import type { ModelBillingAttributionV1 } from "@opengeni/contracts";
import { failureOrigin, type FailureOrigin } from "@opengeni/observability";
import type { TurnRecoveryCause } from "../../observability-metrics/turn-lifecycle";

/** The turn control fields that carry attribution from settlement to the terminal metric. */
export interface TurnFailureOriginControl {
  turnFailureOrigin?: FailureOrigin;
  /**
   * The failure settled for this attempt was a setup failure of a tool server
   * the customer attached (isCustomerMcpServerFailure). Attribution only.
   */
  customerToolServerFailure?: boolean;
}

/**
 * Who a settling turn's failure belongs to: the one attribution both the
 * `turn.failed` record (its `failureOrigin`) and `opengeni_turns_total` use.
 * A failure otherwise ours moves to `customer_tool_server` when a customer's
 * tool server caused it; customer model provider and plan attribution keep
 * precedence. Pure: settlement computes it once, writes it on the record,
 * and keeps the same value with {@link recordSettledTurnFailureOrigin} once
 * the attempt wins settlement.
 */
export function settlingTurnFailureOrigin(
  control: Pick<TurnFailureOriginControl, "customerToolServerFailure">,
  billing: ModelBillingAttributionV1,
  turnStatus: string,
  events: readonly { type: string; payload?: unknown }[],
): FailureOrigin {
  const settled = settledTurnFailureOrigin(billing, turnStatus, events);
  return settled === "platform" && control.customerToolServerFailure === true
    ? "customer_tool_server"
    : settled;
}

/**
 * Keep a won settlement's origin on the turn control, where finalization
 * reads it for `opengeni_turns_total`. Called only after the exact attempt
 * wins durable settlement, with the origin {@link settlingTurnFailureOrigin}
 * gave for it.
 */
export function recordSettledTurnFailureOrigin(
  control: TurnFailureOriginControl,
  origin: FailureOrigin,
): FailureOrigin {
  // One settlement's evidence; a later settlement in this attempt sets its own.
  control.customerToolServerFailure = false;
  control.turnFailureOrigin = origin;
  return origin;
}

/** A tool retry because a customer's own tool server failed setup is theirs. */
export function attributedTurnRecoveryCause(
  cause: TurnRecoveryCause,
  control: TurnFailureOriginControl,
): TurnRecoveryCause {
  return cause === "tool" && control.customerToolServerFailure === true
    ? "customer_tool_server"
    : cause;
}

/** The attribution finalization passes to the terminal turn metric. */
export function turnFailureOriginMetricFields(control: TurnFailureOriginControl): {
  failureOrigin?: FailureOrigin;
} {
  return control.turnFailureOrigin ? { failureOrigin: control.turnFailureOrigin } : {};
}

/** The origin the settled events and the turn's payer establish, before tool-server evidence. */
function settledTurnFailureOrigin(
  billing: ModelBillingAttributionV1,
  turnStatus: string,
  events: readonly { type: string; payload?: unknown }[],
): FailureOrigin {
  const value = events.find((event) => event.type === "turn.failed")?.payload;
  const payload =
    value !== null && typeof value === "object"
      ? (value as {
          code?: unknown;
          waitReason?: unknown;
          refusal?: unknown;
          providerAccountRefusal?: unknown;
          quotaScope?: unknown;
          providerErrorCode?: unknown;
          providerErrorType?: unknown;
        })
      : undefined;
  return failureOrigin({
    // External metering also covers deployment-owned free/anonymous routes.
    // The accepted payer, not the price or metering mode, establishes ownership.
    customerManaged: billing.upstreamPayer !== "deployment",
    outcome: turnStatus === "failed" ? "failed" : "completed",
    code: payload?.code,
    waitReason: payload?.waitReason,
    refusal: payload?.refusal,
    providerAccountRefusal: payload?.providerAccountRefusal,
    quotaScope: payload?.quotaScope,
    // On `provider_unavailable` only the provider's own error event sets these.
    providerStreamError:
      payload?.providerErrorCode !== undefined || payload?.providerErrorType !== undefined,
  });
}
