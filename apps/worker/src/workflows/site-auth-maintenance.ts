import { proxyActivities } from "@temporalio/workflow";
import { WORKFLOW_ACTIVITY_OPTIONS } from "@opengeni/core/workflow-activity-options";
import type * as activities from "../activities";

const maintenanceActivity = proxyActivities<Pick<typeof activities, "maintainSiteAuthConnections">>(
  WORKFLOW_ACTIVITY_OPTIONS.maintainSiteAuth,
);

/** One bounded durable claim/dispatch sweep over provider-managed (external_provider)
 * site-auth connections; the Temporal Schedule owns cadence. */
export async function siteAuthMaintenanceWorkflow(): Promise<void> {
  await maintenanceActivity.maintainSiteAuthConnections();
}
