import { isLegacyBillingAccount, voiceInputCreditBillingActive } from "@opengeni/config";
import { type ApiRouteDeps, callerHasLimitedCredential, requireAccessGrant } from "@opengeni/core";
import {
  type SpeechToTextDeployment,
  createSpeechToTextDeployment,
} from "@opengeni/core/transcription-service";
import {
  ownMeetingsReaching,
  ownRecordingHome,
  ownRecordingWorkspaces,
  recordingVisible,
  sharedRecordingHome,
} from "@opengeni/db";
import type { Context } from "hono";
import { z } from "zod";
import { creditDebitAttributionForGrant } from "../../access-grant-rls";
import { ApiHttpError } from "../../http/api-error";
import { meetingCalendarLookup } from "../../meeting-calendar-title";

/** State and helpers that several of the route groups below share. */
export function createRecordingRouteContext(
  deps: ApiRouteDeps,
  options: { deployment?: SpeechToTextDeployment },
) {
  const { db, observability } = deps;
  /** Telemetry failures never reach the request. */
  const count = (name: string, help: string, labels: Record<string, string>, amount = 1) => {
    try {
      observability?.incrementCounter({ name, help, labels, amount });
    } catch {
      // Product execution never inherits an observability failure.
    }
  };

  const deployment =
    options.deployment ??
    deps.speechToText ??
    createSpeechToTextDeployment({ settings: deps.settings, db });

  const registry = deployment.registry;

  /** The recording owner's own calendars, for naming their meeting. */
  const ownerCalendar = (actor: { workspaceId: string; subjectId: string }) =>
    meetingCalendarLookup({
      db,
      settings: deps.settings,
      workspaceId: actor.workspaceId,
      subjectId: actor.subjectId,
      ...(deps.meetingCalendarFetch ? { fetch: deps.meetingCalendarFetch } : {}),
      onProblem: (problem) =>
        observability?.warn("couldn't read the recording owner's calendar", {
          workspaceId: actor.workspaceId,
          providerDomain: problem.providerDomain,
          reason: problem.reason,
        }),
    });

  /**
   * Who is asking, in which workspace. On a meeting's own routes that is the
   * workspace storing it: the person's own Only me meeting from another
   * workspace of the same organization opens in place in every workspace of it
   * they belong to, so it is read and changed where it is stored, as them, and
   * only with the access this request has there (the same permission, for the
   * same person). Without it the meeting is not found.
   *
   * A meeting shared with this workspace from its owner's Personal workspace
   * is read there too, as the person, with this workspace's access: it is
   * read only for them, so only its owner may change it, with their own
   * access there.
   */
  async function actorFor(c: Context, permission: "sessions:read" | "sessions:create") {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, permission);
    const actor = {
      workspaceId,
      subjectId: grant.subjectId,
      accountId: grant.accountId,
      /** Who a deployment-funded transcript this request asks for is billed to. */
      creditAttribution: creditDebitAttributionForGrant(grant),
      /** What a limited credential changes is marked so; a read needs no answer. */
      limitedCredential:
        permission === "sessions:create" && (await callerHasLimitedCredential(db, grant)),
      /** The workspace that stores the meeting, when it is another than this one. */
      sourceWorkspace: null as { id: string; name: string } | null,
    };
    const recordingId = c.req.param("recordingId");
    if (
      !recordingId ||
      !z.string().uuid().safeParse(recordingId).success ||
      (await recordingVisible(db, { ...actor, recordingId }))
    ) {
      return actor;
    }
    const shared = await sharedRecordingHome(db, { ...actor, recordingId });
    if (shared && shared.ownerSubjectId !== actor.subjectId) {
      if (permission !== "sessions:read") {
        throw new ApiHttpError(403, {
          code: "forbidden",
          message: "Only the person who recorded this meeting can change it.",
          retryable: false,
        });
      }
      return { ...actor, workspaceId: shared.workspaceId };
    }
    const home = await ownRecordingHome(db, {
      subjectId: actor.subjectId,
      recordingId,
      workspaces: await ownRecordingWorkspaces(db, actor),
      reachingWorkspaceId: await ownMeetingsReaching(db, actor),
    });
    // Their own meeting they shared with this workspace opens as their own.
    const own =
      home ??
      (shared
        ? ((await ownRecordingWorkspaces(db, actor)).find(
            (workspace) => workspace.id === shared.workspaceId,
          ) ?? null)
        : null);
    const there = own ? await sameGrantIn(c, own.id, permission, actor) : null;
    if (!own || !there) {
      // Their own meeting shared here, on access that reaches only here: they
      // read it here as everyone it is shared with does.
      return shared && permission === "sessions:read"
        ? { ...actor, workspaceId: shared.workspaceId }
        : actor;
    }
    return {
      ...actor,
      workspaceId: own.id,
      accountId: there.accountId,
      creditAttribution: creditDebitAttributionForGrant(there),
      sourceWorkspace: { id: own.id, name: own.name },
    };
  }

  /**
   * This request's grant in another workspace of the organization, for the
   * same person, with the permission; null without one (a key or delegation
   * scoped to this workspace, a narrower role there, or no access).
   */
  async function sameGrantIn(
    c: Context,
    workspaceId: string,
    permission: "sessions:read" | "sessions:create",
    actor: { subjectId: string; accountId: string },
  ) {
    const grant = await requireAccessGrant(c, deps, workspaceId, permission).catch(() => null);
    return grant && grant.subjectId === actor.subjectId && grant.accountId === actor.accountId
      ? grant
      : null;
  }

  function storage() {
    if (!deps.objectStorage) {
      throw new ApiHttpError(503, {
        code: "upstream_unavailable",
        message: "Recording storage is not configured on this deployment.",
        retryable: false,
      });
    }
    return deps.objectStorage;
  }

  /**
   * Live audio on a model the deployment pays for is charged in credits while
   * they're billed; an account on legacy billing (CloudGeni) keeps it free.
   */
  function liveChargedInCredits(
    provider: { funding: string } | undefined,
    accountId: string,
  ): boolean {
    return (
      provider?.funding === "deployment" &&
      voiceInputCreditBillingActive(deps.settings) &&
      !isLegacyBillingAccount(deps.settings, accountId)
    );
  }

  return {
    count,
    deployment,
    registry,
    ownerCalendar,
    actorFor,
    sameGrantIn,
    storage,
    liveChargedInCredits,
  };
}

export type RecordingRouteContext = ReturnType<typeof createRecordingRouteContext>;
