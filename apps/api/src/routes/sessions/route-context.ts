import { withCurrentSandboxBackend } from "@opengeni/config";
import type { AccessGrant } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  type ResolvedSessionAuthorization,
  requireAccessGrant,
} from "@opengeni/core";
import { getSession } from "@opengeni/db";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ChannelAContext, ChannelAOperation } from "../../sandbox/channel-a/types";
import type { ViewerServices } from "../../sandbox/viewer";

export type SessionRouteDeps = ApiRouteDeps & Pick<ViewerServices, "establishSandboxSession">;

// ══════════════════════ Channel-A structured services (P4.4) ══════════════
//
// FileSystem (list/read/write/delete) + Git (status/diff/log/show) + Terminal
// (exec + interactive PTY), all served API-DIRECT: each route does
//   requireAccessGrant BEFORE Zod parse  ->  resume the box by id in-process
//   (cold->warming CAS + viewer holder)  ->  SandboxChannelAService method
//   ->  inline JSON  ->  release holder + drop handle.
// NO Temporal, NO worker RPC, NO NATS round-trip — reads never ride the bus
// (which would corrupt SSE gap-fill). The notifications (fs.changed/git.changed
// /terminal.pty.*) ride A1 via appendAndPublishEvents. Gated behind
// sandboxOwnershipEnabled (the lease is dormant otherwise). Explicit
// HTTPException(400/404/409) — never a raw ZodError -> 500.

// FS uses files:read for reads, files:write for mutations; Git is read-only
// (rides files:read); Terminal exec + PTY ride terminal:attach.

type ChannelARouteCtx = ChannelAContext & {
  grant: AccessGrant;
  waitSignal: AbortSignal;
  operation: ChannelAOperation;
};

/** State and helpers that several of the route groups below share. */
export function createSessionRouteHelpers(deps: SessionRouteDeps) {
  const { settings, db, bus, workflowClient, objectStorage } = deps;
  const channelAServices = {
    db,
    settings,
    bus,
    objectStorage,
    observability: deps.observability,
    // Read at call time: route-only compositions (tests) have no workflow client.
    wakeSessionWorkflow: (input: Parameters<typeof workflowClient.wakeSessionWorkflow>[0]) =>
      workflowClient.wakeSessionWorkflow(input),
  };

  const requestSessionAuthorization = new WeakMap<Request, ResolvedSessionAuthorization>();

  const relatedSessionAccessFor = (c: Context): "target" | "root" =>
    requestSessionAuthorization.get(c.req.raw)?.relatedSessionAccess ?? "root";

  // ── API-direct stream capabilities + viewer attach (P1.4) ─────────────────
  //
  // All IN-PROCESS: capability negotiation reads the descriptor + the group
  // lease (liveness/epoch); viewer attach acquires a holder on the group lease
  // and (when cold) spins the box up via resume-by-id — NO worker, NO Temporal.
  // Gated behind sandboxOwnershipEnabled (the lease is inert with the flag off).
  //
  // ROUTE DISCIPLINE: requireAccessGrant BEFORE any Zod parse; explicit
  // HTTPException(400) on a parse failure (never a raw ZodError → 500);
  // HTTPException(409) on an epoch fence.

  function assertOwnershipEnabled(): void {
    if (!settings.sandboxOwnershipEnabled) {
      // The viewer-holder lifecycle rides the sandbox lease, which is dormant
      // until the flag flips per-environment. A 404 (not 403) keeps the route
      // invisible while disabled — it does not exist for this deployment yet.
      throw new HTTPException(404, {
        message: "sandbox ownership is not enabled for this deployment",
      });
    }
  }

  // Shared preamble: grant BEFORE parse, ownership gate, session lookup. Returns
  // the resolved context the channel-a seam needs (session narrowed non-null).
  async function channelAPreamble(
    c: Context,
    permission: "files:read" | "files:write" | "terminal:attach",
    operation: ChannelAOperation,
  ): Promise<ChannelARouteCtx> {
    const workspaceId = c.req.param("workspaceId") ?? "";
    const grant = await requireAccessGrant(c, deps, workspaceId, permission);
    assertOwnershipEnabled();
    const sessionId = c.req.param("sessionId") ?? "";
    const session = await getSession(db, workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    return {
      grant,
      accountId: grant.accountId,
      workspaceId,
      // A session stored on a removed backend (OpenSandbox) is served on the
      // backend it runs on now.
      session: withCurrentSandboxBackend(settings, session),
      subjectId: grant.subjectId,
      waitSignal: c.req.raw.signal,
      operation,
    };
  }

  return {
    channelAServices,
    requestSessionAuthorization,
    relatedSessionAccessFor,
    assertOwnershipEnabled,
    channelAPreamble,
  };
}

export type SessionRouteHelpers = ReturnType<typeof createSessionRouteHelpers>;
