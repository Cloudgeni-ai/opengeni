import { TurnExecutionPolicyModelUnavailableError } from "@opengeni/config";
import { failureOrigin, isConnectionOwnedModelId } from "@opengeni/observability";
import { ApplicationFailure } from "@temporalio/activity";
import type { TurnFailureDetail } from "../../turn-failure-detail";
import { TurnAdmissionRefusedError } from "./admission";

/**
 * The code and origin of a typed refusal that can end a claimed attempt
 * before `turn.started`: the chat's model left the catalog or admission
 * refused the turn. Null for anything else, which keeps its uncoded record.
 * A provider definition that changed under the turn stays uncoded: released
 * clients show uncoded failures as "The session stopped unexpectedly", while a
 * coded one would put its internal message in the headline.
 */
export function unstartedTurnFailureDetail(error: unknown): TurnFailureDetail | null {
  if (error instanceof TurnExecutionPolicyModelUnavailableError) {
    return detail(error.code, isConnectionOwnedModelId(error.modelId));
  }
  if (error instanceof TurnAdmissionRefusedError) return detail(error.code, false);
  return null;
}

function detail(code: string, customerManaged: boolean): TurnFailureDetail {
  const origin = failureOrigin({ customerManaged, outcome: "failed", code });
  return { code, failureOrigin: origin === "none" ? "platform" : origin };
}

/**
 * The failure Temporal would make of `error` (`ensureApplicationFailure`: the
 * class name as type, the same message, retryable as before) with the detail
 * added, so a workflow records the code and origin on `turn.failed`. A
 * workflow that predates the detail reads the same type and message.
 */
export function codedUnstartedTurnFailure(
  error: Error,
  failureDetail: TurnFailureDetail,
): ApplicationFailure {
  const failure = ApplicationFailure.create({
    message: error.message,
    type: error.constructor?.name ?? error.name,
    nonRetryable: false,
    details: [failureDetail],
  });
  failure.stack = error.stack ?? "";
  return failure;
}
