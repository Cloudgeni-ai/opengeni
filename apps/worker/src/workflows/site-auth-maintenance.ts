import { proxyActivities } from "@temporalio/workflow";
import type * as activities from "../activities";

const maintenanceActivity = proxyActivities<Pick<typeof activities, "maintainSiteAuthConnections">>(
  {
    startToCloseTimeout: "5 minutes",
    // The activity heartbeats while it runs: a lost worker must not hold the
    // fixed-id execution, and with it every cadence tick, for five minutes.
    heartbeatTimeout: "1 minute",
    retry: { maximumAttempts: 1 },
  },
);

/** One bounded durable claim/dispatch sweep over provider-managed (external_provider)
 * site-auth connections; the Temporal Schedule owns cadence. */
export async function siteAuthMaintenanceWorkflow(): Promise<void> {
  await maintenanceActivity.maintainSiteAuthConnections();
}
