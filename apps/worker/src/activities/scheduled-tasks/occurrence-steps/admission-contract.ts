import type { ScheduledTaskAdmissionRefusalReason } from "@opengeni/db";
import type { DispatchScheduledTaskRunResult } from "../../types";

/** The clock evidence every receipt of this occurrence carries. */
export type AdmissionClock = { clockRevision?: number };

/** Records why this occurrence does not run, or follows a delivery that was accepted first. */
export type RefuseAdmission = (
  reason: ScheduledTaskAdmissionRefusalReason,
  retryable: boolean,
  detail: string,
) => Promise<DispatchScheduledTaskRunResult>;
