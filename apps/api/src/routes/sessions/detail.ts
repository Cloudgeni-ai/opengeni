import {
  SessionDetailsCache,
  readSessionDetails,
  requireAccessGrant,
  sessionDetailsContextUnpaired,
  sessionUsageLimitForRead,
} from "@opengeni/core";
import type { AccessGrant, Session } from "@opengeni/contracts";
import { PROVIDER_SAFETY_REFUSAL_CODE } from "@opengeni/contracts/provider-refusal";
import {
  getLatestSessionModelContext,
  getSessionForSubject,
  getTurnProviderRefusal,
  type Database,
} from "@opengeni/db";
import {
  backgroundCommandActivityForSessions,
  listSessionBackgroundCommands,
  requestSessionBackgroundCommandCancellation,
} from "@opengeni/db/session-background-commands";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { disconnectAuditActor } from "../../http/disconnect-audit-actor";
import {
  connectedCommandStopRpc,
  deliverConnectedCommandStop,
} from "../../sandbox/command-completion";
import { readSessionResponsePair } from "../session-response-reads";
import {
  acceptsCompactSessionResponse,
  compactSessionResponse,
  loadEffectivePolicyContext,
  sessionAutomationFacts,
  sessionResponse,
  sessionScheduleTargetsForGrant,
} from "./projection";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

/** One immediate stop attempt; a sleeping compute sandbox wakes within it. */
const BACKGROUND_COMMAND_STOP_DELIVERY_TIMEOUT_MS = 5_000;

const PARTIAL_DETAILS_TTL_MS = 2_000;

/**
 * Adds the provider's own reason for a safety refusal, for a person reading
 * the failed chat in the app. Agents and keys read the failure without it.
 */
async function failureDiagnosticsForReader(
  c: Context,
  db: Database,
  grant: AccessGrant,
  session: Pick<Session, "id" | "workspaceId" | "failureDiagnostics">,
): Promise<Pick<Session, "failureDiagnostics">> {
  const diagnostics = session.failureDiagnostics;
  const payload = diagnostics?.payload as Record<string, unknown> | null | undefined;
  if (!diagnostics?.turnId || payload?.code !== PROVIDER_SAFETY_REFUSAL_CODE) return {};
  if (disconnectAuditActor(c, { subjectId: grant.subjectId, grant }).source !== "app") return {};
  const providerRefusal = await getTurnProviderRefusal(
    db,
    session.workspaceId,
    session.id,
    diagnostics.turnId,
  );
  return providerRefusal
    ? { failureDiagnostics: { ...diagnostics, payload: { ...payload, providerRefusal } } }
    : {};
}

export function registerSessionDetailRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { settings, db, bus } = deps;
  const { relatedSessionAccessFor } = helpers;
  const sessionDetailsCache = new SessionDetailsCache();

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    // A compact response never carries Skill folders, so its read leaves them unread.
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
      acceptsCompactSessionResponse(c) ? "omit" : "read",
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    // Independent reads of the already-authorized session: the effective
    // policy context depends only on the session row, not on the activity or
    // schedule annotations, so all three are read concurrently.
    const [[activity, scheduleTargets, policy, failure], usageLimit] =
      await readSessionResponsePair(
        db,
        () =>
          Promise.all([
            backgroundCommandActivityForSessions(db, {
              accountId: grant.accountId,
              workspaceId,
              sessionIds: [sessionId],
            }),
            sessionScheduleTargetsForGrant(db, grant, workspaceId, [sessionId]),
            loadEffectivePolicyContext(
              deps,
              workspaceId,
              grant.subjectId,
              [session],
              compactSessionResponse(c),
            ),
            failureDiagnosticsForReader(c, db, grant, session),
          ]),
        () => sessionUsageLimitForRead(db, session, { subjectId: grant.subjectId }),
      );
    return c.json(
      sessionResponse(
        {
          ...session,
          ...failure,
          ...(usageLimit ? { usageLimit } : {}),
          ...sessionAutomationFacts(scheduleTargets, sessionId),
          ...(activity.get(sessionId)
            ? { backgroundCommandActivity: activity.get(sessionId) }
            : {}),
        },
        policy,
      ),
    );
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/configuration", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
    );
    if (!session) throw new HTTPException(404, { message: "session not found" });
    const policy = await loadEffectivePolicyContext(
      deps,
      workspaceId,
      grant.subjectId,
      [session],
      false,
    );
    c.header("Cache-Control", "private, no-store");
    return c.json(sessionResponse(session, policy));
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/model-context", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return c.json(
      await getLatestSessionModelContext(db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
      }),
    );
  });

  // The chat's Details panel: a cheap summary from stored data, no model calls.
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/details", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const sessionId = c.req.param("sessionId");
    if (!z.string().uuid().safeParse(sessionId).success) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const session = await getSessionForSubject(
      db,
      workspaceId,
      sessionId,
      grant.subjectId,
      relatedSessionAccessFor(c),
      "omit",
    );
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    c.header("Cache-Control", "private, no-store");
    const input = {
      accountId: grant.accountId,
      workspaceId,
      subjectId: grant.subjectId,
      session,
    };
    const cacheKey = sessionDetailsCache.key(input);
    const cached = sessionDetailsCache.get(cacheKey);
    if (cached) return c.json(cached);
    let complete = true;
    const details = await readSessionDetails(deps, input, (part, error) => {
      complete = false;
      deps.observability?.warn("session details part unavailable", {
        part,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    // A part that failed, or a context whose summary has not landed yet, is
    // retried soon, without every panel open rerunning all parts.
    sessionDetailsCache.set(
      cacheKey,
      details,
      complete && !sessionDetailsContextUnpaired(details) ? undefined : PARTIAL_DETAILS_TTL_MS,
    );
    return c.json(details);
  });

  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/background-commands", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const sessionId = c.req.param("sessionId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    const commands = await listSessionBackgroundCommands(db, {
      accountId: grant.accountId,
      workspaceId,
      sessionId,
      activeOnly: true,
    });
    return c.json({ commands });
  });

  app.delete(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/background-commands/:commandId",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const sessionId = c.req.param("sessionId");
      const commandId = c.req.param("commandId");
      if (!z.string().uuid().safeParse(commandId).success) {
        throw new HTTPException(404, { message: "background command not found" });
      }
      const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:control");
      const result = await requestSessionBackgroundCommandCancellation(db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId,
        commandId,
        subjectId: grant.subjectId,
      });
      if (!result.command) {
        throw new HTTPException(404, { message: "background command not found" });
      }
      const { stopTarget, ...body } = result;
      if (stopTarget) {
        // Deliver the cancellation now rather than on the next reconciliation
        // pass. The runner's pushed exit settles the command; when this
        // delivery fails, the reconciler delivers it on its next pass.
        const budgetMs = Math.min(
          settings.sandboxSelfhostedControlTimeoutMs,
          BACKGROUND_COMMAND_STOP_DELIVERY_TIMEOUT_MS,
        );
        const delivery = await deliverConnectedCommandStop(
          connectedCommandStopRpc({
            db,
            settings,
            connect: async () => bus.getRequestConnection(),
            budgetMs,
          }),
          stopTarget,
          budgetMs,
        );
        if (!delivery.delivered) {
          deps.observability?.warn("background command stop delivery deferred", {
            commandId,
            error: delivery.error,
          });
        }
      }
      return c.json(body);
    },
  );
}
