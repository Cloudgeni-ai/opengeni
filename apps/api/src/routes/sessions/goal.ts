import {
  ApplySessionGoalRevisionRequest,
  ClearSessionContextRequest,
  CompactSessionContextRequest,
  GOAL_SESSION_FAILED_RATIONALE,
  ListSessionGoalRevisionsQuery,
  RejectSessionGoalRevisionRequest,
  RollbackSessionGoalRevisionRequest,
  type SessionGoalRevision,
  UpdateSessionGoalRequest,
  goalStoppedWithFailedChat,
} from "@opengeni/contracts";
import {
  GoalResumeBlockedError,
  assertGoalResumeAllowed,
  requireAccessGrant,
  workflowIdForSession,
} from "@opengeni/core";
import {
  GoalStoppedWithFailedChatError,
  SessionContextBusyError,
  SessionControlConflictError,
  SessionGoalNotFoundError,
  clearSessionContext,
  clearSessionGoal,
  getSession,
  getSessionGoal,
  getSessionGoalRevision,
  getSessionGoalWithContinuation,
  listSessionGoalRevisionPage,
  listSessionGoalRevisions,
  rejectSessionGoalRevisionWithEvent,
  requestSessionCompaction,
  setSessionGoalStatusWithEvent,
  upsertSessionGoalWithEvent,
} from "@opengeni/db";
import { appendAndPublishEvents, publishDurableSessionEvents } from "@opengeni/events";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  SESSION_SEQUENCE_HEADER,
  assertSessionExists,
  requireSessionSequence,
} from "../../http/common";
import { goalLimitedByCaller } from "../../goal-caller";
import { parseRequestBody, parseRequestJson, parseRequestQuery } from "../../http/request-body";
import { requireAiProcessingConsent } from "../ai-processing-consent";
import type { SessionRouteDeps } from "./route-context";

export function registerSessionGoalRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db, bus, workflowClient } = deps;
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/goal", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    const observedSequence = await requireSessionSequence(db, workspaceId, sessionId);
    const goal = await getSessionGoalWithContinuation(db, workspaceId, sessionId);
    c.header(SESSION_SEQUENCE_HEADER, String(observedSequence));
    if (!goal) {
      // `?absent=null` opts in to a successful `null` for a goal-less session,
      // so a browser polling a fresh chat logs no failed request. Without it
      // the original 404 contract is unchanged for existing clients.
      if (c.req.query("absent") === "null") {
        return c.json(null);
      }
      throw new HTTPException(404, { message: "session goal not found" });
    }
    return c.json(goal);
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    return c.json(await listSessionGoalRevisions(db, workspaceId, sessionId));
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions/page", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const parsedQuery = parseRequestQuery(
      ListSessionGoalRevisionsQuery,
      {
        limit: c.req.query("limit"),
        before: c.req.query("before"),
      },
      { status: 400, message: "invalid goal revision page query" },
    );
    const query = parsedQuery;
    try {
      return c.json(
        await listSessionGoalRevisionPage(db, workspaceId, sessionId, {
          limit: query.limit,
          ...(query.before ? { before: query.before } : {}),
        }),
      );
    } catch (error) {
      if (error instanceof SessionControlConflictError) {
        throw new HTTPException(409, { message: error.message, cause: error });
      }
      throw error;
    }
  });

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions/:revisionId/apply",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      const sessionId = c.req.param("sessionId");
      await assertSessionExists(db, workspaceId, sessionId);
      const payload = await parseRequestJson(c, ApplySessionGoalRevisionRequest);
      await requireAiProcessingConsent(c, deps);
      const revision = await getSessionGoalRevision(
        db,
        workspaceId,
        sessionId,
        c.req.param("revisionId"),
      );
      if (!revision || revision.disposition !== "proposed") {
        throw new HTTPException(404, {
          message: "goal rewrite proposal not found",
        });
      }
      if (!goalProposalMatchesExpectedRevision(revision, payload.expectedObjectiveRevision)) {
        throw new HTTPException(409, {
          message: `goal proposal was based on objective revision ${revision.baseObjectiveRevision}; requested fence ${payload.expectedObjectiveRevision} cannot apply it`,
        });
      }
      try {
        const { goal, workflowWakeRevision, events } = await upsertSessionGoalWithEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          text: revision.text,
          successCriteria: revision.successCriteria,
          rootConstraints: revision.rootConstraints,
          mutationPolicy: revision.mutationPolicy,
          expectedObjectiveRevision: payload.expectedObjectiveRevision,
          expectedGoalId: revision.goalId,
          changeKind: revision.changeKind,
          changeRationale: payload.rationale ?? `Applied goal proposal ${revision.id}`,
          sourceProposalId: revision.id,
          createdBy: "api",
          limitedCredential: await goalLimitedByCaller(db, grant),
          actor: "api",
        });
        await publishDurableSessionEvents(bus, workspaceId, sessionId, events);
        if (workflowWakeRevision !== null) {
          await workflowClient.wakeSessionWorkflow({
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            workflowId: workflowIdForSession(sessionId),
            wakeRevision: workflowWakeRevision,
          });
        }
        return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
      } catch (error) {
        if (error instanceof SessionControlConflictError) {
          throw new HTTPException(409, {
            message: error.message,
            cause: error,
          });
        }
        throw error;
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions/:revisionId/reject",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      const sessionId = c.req.param("sessionId");
      await assertSessionExists(db, workspaceId, sessionId);
      const payload = await parseRequestJson(c, RejectSessionGoalRevisionRequest);
      try {
        const result = await rejectSessionGoalRevisionWithEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          revisionId: c.req.param("revisionId"),
          expectedObjectiveRevision: payload.expectedObjectiveRevision,
          rationale: payload.rationale,
        });
        await publishDurableSessionEvents(bus, workspaceId, sessionId, result.events);
        return c.json({ revision: result.revision, replay: result.replay });
      } catch (error) {
        if (error instanceof SessionGoalNotFoundError) {
          throw new HTTPException(404, { message: "goal rewrite proposal not found" });
        }
        if (error instanceof SessionControlConflictError) {
          throw new HTTPException(409, { message: error.message, cause: error });
        }
        throw error;
      }
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/goal/revisions/:revisionId/rollback",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      const sessionId = c.req.param("sessionId");
      await assertSessionExists(db, workspaceId, sessionId);
      const payload = await parseRequestJson(c, RollbackSessionGoalRevisionRequest);
      await requireAiProcessingConsent(c, deps);
      const revision = await getSessionGoalRevision(
        db,
        workspaceId,
        sessionId,
        c.req.param("revisionId"),
      );
      if (!revision || revision.disposition !== "applied") {
        throw new HTTPException(404, { message: "applied goal revision not found" });
      }
      try {
        const { goal, workflowWakeRevision, events } = await upsertSessionGoalWithEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          text: revision.text,
          successCriteria: revision.successCriteria,
          rootConstraints: revision.rootConstraints,
          mutationPolicy: revision.mutationPolicy,
          expectedObjectiveRevision: payload.expectedObjectiveRevision,
          expectedGoalId: revision.goalId,
          changeKind: "replacement",
          changeRationale: payload.rationale,
          rollbackOfRevisionId: revision.id,
          createdBy: "api",
          limitedCredential: await goalLimitedByCaller(db, grant),
          actor: "api",
        });
        await publishDurableSessionEvents(bus, workspaceId, sessionId, events);
        if (workflowWakeRevision !== null) {
          await workflowClient.wakeSessionWorkflow({
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            workflowId: workflowIdForSession(sessionId),
            wakeRevision: workflowWakeRevision,
          });
        }
        return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
      } catch (error) {
        if (error instanceof SessionControlConflictError) {
          throw new HTTPException(409, { message: error.message, cause: error });
        }
        throw error;
      }
    },
  );

  app.patch("/v1/workspaces/:workspaceId/sessions/:sessionId/goal", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const payload = await parseRequestJson(c, UpdateSessionGoalRequest);
    if (!("status" in payload) || payload.status === "active") {
      await requireAiProcessingConsent(c, deps);
    }
    const existing = await getSessionGoal(db, workspaceId, sessionId);
    if (!existing) {
      throw new HTTPException(404, { message: "session goal not found" });
    }
    if (!("status" in payload)) {
      try {
        const { goal, workflowWakeRevision, events } = await upsertSessionGoalWithEvent(db, {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          text: payload.text,
          successCriteria:
            payload.successCriteria !== undefined
              ? payload.successCriteria
              : existing.successCriteria,
          rootConstraints:
            payload.rootConstraints !== undefined
              ? payload.rootConstraints
              : existing.rootConstraints,
          maxAutoContinuations: existing.maxAutoContinuations,
          mutationPolicy: payload.mutationPolicy ?? existing.mutationPolicy,
          expectedObjectiveRevision: payload.expectedObjectiveRevision,
          changeKind: "replacement",
          changeRationale: payload.rationale,
          createdBy: "api",
          limitedCredential: await goalLimitedByCaller(db, grant),
          actor: "api",
        });
        if (events.length > 0) {
          await bus.publish(workspaceId, sessionId, events);
        }
        if (workflowWakeRevision !== null) {
          await workflowClient.wakeSessionWorkflow({
            accountId: grant.accountId,
            workspaceId,
            sessionId,
            workflowId: workflowIdForSession(sessionId),
            wakeRevision: workflowWakeRevision,
          });
        }
        return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
      } catch (error) {
        if (error instanceof SessionControlConflictError) {
          throw new HTTPException(409, {
            message: error.message,
            cause: error,
          });
        }
        throw error;
      }
    }
    if (existing.status === "completed") {
      throw new HTTPException(409, {
        message: "session goal is completed; set a new goal instead",
      });
    }
    if (payload.status === "paused") {
      const { goal, events } = await setSessionGoalStatusWithEvent(db, workspaceId, sessionId, {
        status: "paused",
        ...(payload.rationale ? { rationale: payload.rationale } : {}),
        pausedReason: "api",
        event: {
          type: "goal.paused",
          actor: "api",
          reason: "api",
          ...(payload.rationale ? { rationale: payload.rationale } : {}),
        },
      });
      if (events.length > 0) {
        await bus.publish(workspaceId, sessionId, events);
      }
      return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
    }
    // Resume: only valid from paused; resets counters and re-arms the loop.
    // A goal whose chat a failure stopped (an active one reads as paused)
    // continues only when a message revives the chat.
    if (
      goalStoppedWithFailedChat(existing, (await getSession(db, workspaceId, sessionId))?.status)
    ) {
      throw new HTTPException(409, { message: GOAL_SESSION_FAILED_RATIONALE });
    }
    if (existing.status !== "paused") {
      throw new HTTPException(409, {
        message: `session goal is ${existing.status}; only paused goals can be resumed`,
      });
    }
    const { goal, changed, workflowWakeRevision, events } = await setSessionGoalStatusWithEvent(
      db,
      workspaceId,
      sessionId,
      {
        status: "active",
        beforeResume: (tx, session, causalTurn) =>
          assertGoalResumeAllowed({ ...deps, db: tx }, session, causalTurn).catch(
            (error: unknown) => {
              if (error instanceof GoalResumeBlockedError) {
                throw new HTTPException(422, { message: error.message, cause: error });
              }
              throw error;
            },
          ),
        limitedCredential: await goalLimitedByCaller(db, grant),
        event: { type: "goal.resumed", actor: "api" },
      },
    ).catch((error: unknown) => {
      // A failure stopped the chat after the check above: same answer.
      if (error instanceof GoalStoppedWithFailedChatError) {
        throw new HTTPException(409, { message: error.message, cause: error });
      }
      throw error;
    });
    // `changed` guards the racing-PATCH case: both requests can pass the
    // status pre-check, but only the transition winner emits and wakes.
    if (changed) {
      if (events.length > 0) {
        await bus.publish(workspaceId, sessionId, events);
      }
      // signalWithStart restarts an eligible idle workflow so the durable goal
      // revision is evaluated. A closed workspace/session gate keeps the
      // revision inert until that gate's own Resume mutation commits its wake.
      if (workflowWakeRevision !== null) {
        await workflowClient.wakeSessionWorkflow({
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          workflowId: workflowIdForSession(sessionId),
          wakeRevision: workflowWakeRevision,
        });
      }
    }
    return c.json((await getSessionGoalWithContinuation(db, workspaceId, sessionId)) ?? goal);
  });

  app.delete("/v1/workspaces/:workspaceId/sessions/:sessionId/goal", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    const { events } = await clearSessionGoal(db, workspaceId, sessionId, {
      actor: grant.principalKind === "agent_attempt" ? "agent" : "api",
    }).catch((error: unknown) => {
      if (error instanceof SessionControlConflictError) {
        throw new HTTPException(409, { message: error.message, cause: error });
      }
      throw error;
    });
    if (events.length > 0) {
      try {
        await bus.publish(workspaceId, sessionId, events);
      } catch {
        console.warn("[api] cleared-goal live publish failed; durable event reconciles on replay", {
          errorClass: "EventPublishOperationError",
          errorCode: "cleared_goal_live_publish_failed",
          origin: "api",
        });
      }
    }
    return c.body(null, 204);
  });
}

export function registerSessionContextRoutes(app: Hono, deps: SessionRouteDeps): void {
  const { db, bus, workflowClient } = deps;
  // Operator context controls (slash-command palette: /clear, /compact). These
  // are session/operator actions — NOT a structured channel to the agent. Both
  // require sessions:control.

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/context/clear", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    // Explicit confirm on the wire (literal true) — an empty/accidental POST
    // cannot wipe context. Mirrors the client-side confirm affordance. A
    // missing/false confirm is a client error (400), not a server fault.
    parseRequestBody(ClearSessionContextRequest, await c.req.json().catch(() => ({})), {
      status: 400,
      message: "context clear requires an explicit { confirm: true }",
    });
    // The database checks this under workspace/session locks so a turn cannot
    // start between an API precheck and the history rewrite.
    const result = await clearSessionContext(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId,
    }).catch((error: unknown) => {
      if (error instanceof SessionContextBusyError) {
        throw new HTTPException(409, { message: error.message });
      }
      throw error;
    });
    await appendAndPublishEvents(db, bus, workspaceId, sessionId, [
      {
        type: "session.context.cleared",
        payload: {
          clearedBy: "api",
          supersededItems: result.supersededItems,
          markerPosition: result.markerPosition,
        },
      },
    ]);
    return c.body(null, 204);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/context/compact", async (c) => {
    await requireAiProcessingConsent(c, deps);
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    await assertSessionExists(db, workspaceId, sessionId);
    parseRequestBody(CompactSessionContextRequest, (await c.req.json().catch(() => ({}))) ?? {});
    // /compact sets one durable request. The worker clears it only in the same
    // fenced transaction that installs replacement history, so failed or stale
    // attempts cannot lose the request.
    const requested = await requestSessionCompaction(db, workspaceId, sessionId);
    await workflowClient.wakeSessionWorkflow({
      accountId: grant.accountId,
      workspaceId,
      sessionId,
      workflowId: requested.temporalWorkflowId,
      wakeRevision: requested.wakeRevision,
    });
    return c.json({
      status: "pending",
      message: "Compaction will run at the next safe boundary.",
    });
  });
}

export function goalProposalMatchesExpectedRevision(
  revision: Pick<SessionGoalRevision, "baseObjectiveRevision">,
  expectedObjectiveRevision: number,
): boolean {
  return revision.baseObjectiveRevision === expectedObjectiveRevision;
}
