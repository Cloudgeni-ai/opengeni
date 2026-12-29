import { proxyActivities } from "@temporalio/workflow";
import type * as activities from "../../src/activities";

// The production turn activity under a short heartbeat timeout, so a test can
// prove on a real Temporal server that a slow claim is not a dead worker. The
// production session workflow uses the same options with two minutes.
const turn = proxyActivities<Pick<typeof activities, "runAgentTurn">>({
  startToCloseTimeout: "5 minutes",
  heartbeatTimeout: "2 seconds",
  retry: { maximumAttempts: 1 },
});

export async function claimLivenessWorkflow(
  input: Parameters<typeof activities.runAgentTurn>[0],
): Promise<Awaited<ReturnType<typeof activities.runAgentTurn>>> {
  return await turn.runAgentTurn(input);
}
