import { continueAsNew, log, proxyActivities, sleep, workflowInfo } from "@temporalio/workflow";
import type { BackgroundCommandCredentialsState } from "../background-command-credentials-contract";
import type * as activities from "../activities";

const renewal = proxyActivities<Pick<typeof activities, "renewBackgroundCommandCredentials">>({
  startToCloseTimeout: "5 minutes",
  retry: { initialInterval: "5 seconds", maximumInterval: "1 minute", maximumAttempts: 3 },
});

// A box that stays unreachable this many steps in a row is given up; its
// tokens expire within the hour.
const MAX_CONSECUTIVE_FAILURES = 20;
const FAILURE_RETRY = "1 minute";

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
