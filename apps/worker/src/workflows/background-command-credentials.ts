import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import { continueAsNew, log, proxyActivities, sleep, workflowInfo } from "@temporalio/workflow";
import {
  BACKGROUND_CREDENTIAL_RENEWAL_FAILURE_RETRY_MS,
  BACKGROUND_CREDENTIAL_RENEWAL_MAX_FAILURES,
  type BackgroundCommandCredentialsState,
} from "../background-command-credentials-contract";
import type * as activities from "../activities";

const renewal = proxyActivities<Pick<typeof activities, "renewBackgroundCommandCredentials">>(
  WORKFLOW_ACTIVITY_OPTIONS.renewBackgroundCommandCredentials,
);

// A box that stays unreachable this many steps in a row is given up; its
// tokens expire within the hour.
// Shared with the Postgres port (orchestrator/jobs/definitions.ts).
const MAX_CONSECUTIVE_FAILURES = BACKGROUND_CREDENTIAL_RENEWAL_MAX_FAILURES;
const FAILURE_RETRY = BACKGROUND_CREDENTIAL_RENEWAL_FAILURE_RETRY_MS;

/**
 * Keeps one attempt's cloud identity files for the session's background
 * commands after the turn, renewed until none runs on the box any more.
 * The state never holds credential material.
 */
export async function backgroundCommandCredentialsWorkflow(
  initial: BackgroundCommandCredentialsState,
): Promise<void> {
  let state = initial;
  let failures = 0;
  while (!workflowInfo().continueAsNewSuggested) {
    let step: Awaited<ReturnType<typeof renewal.renewBackgroundCommandCredentials>>;
    try {
      step = await renewal.renewBackgroundCommandCredentials(state);
      failures = 0;
    } catch (error) {
      failures += 1;
      if (failures >= MAX_CONSECUTIVE_FAILURES) {
        log.warn("background command credential renewal gave up", {
          sessionId: state.target.sessionId,
          error: error instanceof Error ? error.name : "unknown",
        });
        return;
      }
      await sleep(FAILURE_RETRY);
      continue;
    }
    if (step.action === "stop") return;
    state = step.state;
    await sleep(step.sleepMs);
  }
  await continueAsNew<typeof backgroundCommandCredentialsWorkflow>(state);
}
