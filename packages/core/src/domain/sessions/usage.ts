import { type Settings, sandboxResourceClassForPlanTier } from "@opengeni/config";
import type { AccessGrant } from "@opengeni/contracts";
import { resolveSandboxPlanStandingInWorkspace } from "@opengeni/db";
import type { Observability } from "@opengeni/observability";
import { recordWorkspaceUsage } from "../../billing/limits";
import type { ApiRouteDeps } from "../../dependencies";
import type { CreateSessionOutcome, CreateSessionRequestOutcome } from "./outcomes";

export async function withSessionCreateUsageRecording(input: {
  deps: ApiRouteDeps;
  grant: AccessGrant;
  workspaceId: string;
  startMode: "realtime" | "standard" | undefined;
  origin: "system" | "user";
  createOutcome: CreateSessionOutcome;
}): Promise<CreateSessionRequestOutcome> {
  let usageRecording: CreateSessionRequestOutcome["usageRecording"] = "recorded";
  if (input.startMode !== "realtime") {
    try {
      await recordWorkspaceUsage(input.deps, {
        accountId: input.grant.accountId,
        workspaceId: input.workspaceId,
        subjectId: input.grant.subjectId,
        eventType: "agent_run.created",
        quantity: 1,
        unit: "run",
        sourceResourceType: "session",
        sourceResourceId: input.createOutcome.session.id,
        sessionId: input.createOutcome.session.id,
        initiator: input.createOutcome.session.createdBy,
        initiatorContext: input.createOutcome.session.createdByContext,
        origin: input.origin,
        idempotencyKey: `agent_run.created:${input.workspaceId}:${input.createOutcome.session.id}`,
      });
    } catch (error) {
      usageRecording = "failed";
      reportSessionUsageRecordingFailure(input.deps.observability, error, {
        workspaceId: input.workspaceId,
        sessionId: input.createOutcome.session.id,
      });
    }
  }
  return { ...input.createOutcome, usageRecording };
}

/** Whether an organization's plan lets its boxes be large: a Free or unpaid
 * organization gets the unpaid resource class, whose boxes are always
 * standard. A failed read counts as not allowed, so a create is never refused
 * over it and the session is standard. */
export async function organizationPlanAllowsLargeSandbox(
  db: ApiRouteDeps["db"],
  settings: Pick<Settings, "subscriptionPlansEnabled">,
  input: { accountId: string; workspaceId: string },
): Promise<boolean> {
  try {
    const standing = await resolveSandboxPlanStandingInWorkspace(db, input);
    return (
      sandboxResourceClassForPlanTier(standing.tier, {
        paidHistory: standing.paidHistory,
        subscriptionPlansEnabled: settings.subscriptionPlansEnabled,
      }) !== "unpaid"
    );
  } catch {
    return false;
  }
}

/** A session that started without its usage record. The committed session
 * outcome remains authoritative, so this is the only trace of the missing
 * record: an error naming the session and the database's reason. Without an
 * observability sink, a fixed public projection only. */
export function reportSessionUsageRecordingFailure(
  observability: Pick<Observability, "error"> | null | undefined,
  error: unknown,
  session: { workspaceId: string; sessionId: string },
): void {
  if (observability) {
    observability.error("session usage recording failed after committed create", {
      ...session,
      errorCode: "session_create_usage_recording_failed",
      error,
    });
    return;
  }
  console.warn(
    "[sessions] usage recording failed after committed session create; returning committed outcome",
    {
      errorClass: "UsageRecordingError",
      errorCode: "session_create_usage_recording_failed",
      origin: "core",
    },
  );
}
