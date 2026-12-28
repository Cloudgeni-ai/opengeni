import { streamTokenDegraded, withCurrentSandboxBackend } from "@opengeni/config";
import {
  type AccessGrant,
  AcknowledgeStreamRequest,
  AttachViewerRequest,
  type AttachViewerResponse,
  RenewViewerStreamsRequest,
  type RenewViewerStreamsResponse,
  type SandboxBackend,
  ViewerHeartbeatRequest,
} from "@opengeni/contracts";
import {
  MissingPermissionRefusal,
  hasPermission,
  managedSessionGroupBackend,
  relayConfigFromSettings,
  requireAccessGrant,
  requirePermission,
} from "@opengeni/core";
import {
  countAllSessionsInGroup,
  getEnrollment,
  getLiveEnrollmentConnection,
  getSandbox,
  getSession,
  getStreamAcknowledgment,
  listSessionIdsInGroup,
  readActiveSandbox,
  recordStreamAcknowledgment,
  revokeViewer,
} from "@opengeni/db";
import {
  NatsControlRpc,
  SelfhostedSession,
  negotiateCapabilities,
  negotiateSelfhostedCapabilities,
  resolveConnectedMachineWorkspaceRoot,
  selectBackend,
} from "@opengeni/runtime/sandbox";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import { ApiHttpError } from "../../http/api-error";
import { parseRequestBody } from "../../http/request-body";
import { withoutRequestIdleTimeout } from "../../http/request-idle-timeout";
import {
  type DesktopStreamMint,
  type TerminalStreamMint,
  type ViewerServices,
  attachViewer,
  detachViewer,
  heartbeatSessionViewer,
  mintDesktopStream,
  mintTerminalStream,
  readGroupLease,
  renewViewerStreams,
  resolveActiveDesktopTransport,
  viewerHeartbeatIntervalMs,
  viewerIdleDrainMs,
  viewerInteractionAgeFor,
} from "../../sandbox/viewer";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

const VIEWER_LIFECYCLE_PERMISSIONS = ["stream:view", "terminal:attach", "files:write"] as const;

function requireViewerLifecyclePermission(grant: AccessGrant): void {
  if (
    VIEWER_LIFECYCLE_PERMISSIONS.some((permission) => hasPermission(grant.permissions, permission))
  ) {
    return;
  }
  throw new MissingPermissionRefusal("stream:view", {
    message: "You don't have permission to watch or use this chat's computer.",
  });
}

export function registerViewerRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { settings, db, bus, objectStorage } = deps;
  const { relatedSessionAccessFor, assertOwnershipEnabled } = helpers;
  const viewerServices: ViewerServices = {
    db,
    settings,
    bus,
    objectStorage,
    ...(deps.establishSandboxSession
      ? { establishSandboxSession: deps.establishSandboxSession }
      : {}),
  };

  // Resolve the shared-exposure disclosure for a session's group: `shared` when
  // the group has >1 session (addendum E.1), and the OTHER sessions' ids ONLY
  // (never their conversation/metadata; the query selects only id — stress g).
  // `shared` counts every member, including Only-me sessions the caller cannot
  // read, because sharing is a property of the box; the ids stay actor-scoped.
  async function resolveSharedExposure(
    workspaceId: string,
    session: { id: string; sandboxGroupId: string },
  ): Promise<{ shared: boolean; sharedSessionIds: string[] }> {
    const [ids, memberCount] = await Promise.all([
      listSessionIdsInGroup(db, workspaceId, session.sandboxGroupId),
      countAllSessionsInGroup(db, workspaceId, session.sandboxGroupId),
    ]);
    const others = ids.filter((id) => id !== session.id);
    return { shared: memberCount > 1 || others.length > 0, sharedSessionIds: others };
  }

  // What a caller needs for each live plane. Opening a stream and renewing one both
  // run exactly this, so access that ended also ends at the next renewal.
  //
  // Consent gate (P3.2 / addendum E.1): only the explicitly requested, un-redacted
  // desktop plane needs acknowledgment. Terminal and files retain their independent
  // permission boundaries.
  async function requireViewerPlanes(
    grant: AccessGrant,
    workspaceId: string,
    session: { id: string; sandboxGroupId: string },
    planes: { desktop: boolean; terminal: boolean; files?: boolean },
  ): Promise<void> {
    if (planes.desktop) requirePermission(grant, "stream:view");
    if (planes.terminal) requirePermission(grant, "terminal:attach");
    if (planes.files) requirePermission(grant, "files:write");
    if (!planes.desktop) return;
    const { shared } = await resolveSharedExposure(workspaceId, session);
    const ack = await getStreamAcknowledgment(db, {
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      subjectId: grant.subjectId,
    });
    if (!ack?.acknowledgedUnredacted) {
      throw new HTTPException(409, { message: "stream_acknowledgment_required" });
    }
    if (shared && !ack.acknowledgedShared) {
      throw new HTTPException(409, { message: "shared_acknowledgment_required" });
    }
  }

  // GET .../stream-capabilities — the capability-negotiation read. Returns the
  // SessionCapabilities doc (descriptor + lease liveness/epoch + os + the
  // shared-exposure disclosure + the calling principal's acknowledgment state),
  // API-direct. It is a pure descriptor read: every URL/token stays null until an
  // exact, permission-checked POST /viewers grant mints it just in time.
  app.get("/v1/workspaces/:workspaceId/sessions/:sessionId/stream-capabilities", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId, "sessions:read");
    assertOwnershipEnabled();
    const sessionId = c.req.param("sessionId");
    const storedSession = await getSession(db, workspaceId, sessionId);
    if (!storedSession) {
      throw new HTTPException(404, { message: "session not found" });
    }
    // A session stored on a removed backend (OpenSandbox) reports the backend
    // it runs on now.
    const session = withCurrentSandboxBackend(settings, storedSession);
    // Capability truth follows the ACTIVE placement, not the session's managed
    // home lease. A connected machine has no Modal group lease; treating that
    // absence as `cold` makes the client suppress the very viewer attach that
    // would mint its relay terminal/desktop cells. Resolve the active target once
    // and use the selfhosted liveness probe when it is a connected machine.
    const activeSandbox = session.activeSandboxId
      ? await getSandbox(
          db,
          { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
          session.activeSandboxId,
        )
      : null;
    const selfhostedActive = activeSandbox?.kind === "selfhosted";
    const lease = await readGroupLease(
      { db, settings },
      { workspaceId, sandboxGroupId: session.sandboxGroupId },
    );
    const { shared, sharedSessionIds } = await resolveSharedExposure(workspaceId, session);
    const visibleSharedSessionIds = relatedSessionAccessFor(c) === "root" ? sharedSessionIds : [];
    // Per-principal acknowledgment: A acknowledging does not consent for B. The
    // Surface consent state so the UI can decide whether an explicit desktop
    // grant may be requested. This descriptor read never mints a credential; the
    // POST /viewers grant below re-checks both consent bits and stream:view.
    const ack = await getStreamAcknowledgment(db, {
      workspaceId,
      sandboxGroupId: session.sandboxGroupId,
      subjectId: grant.subjectId,
    });
    const acknowledged = ack
      ? ack.acknowledgedUnredacted && (!shared || ack.acknowledgedShared)
      : false;

    // This GET is deliberately descriptor-only: no provider resume, display/ttyd
    // startup, port exposure, or short-lived bearer mint. Besides enforcing least
    // privilege, that keeps the 120-second stream credentials from aging before a
    // user opens their surface. POST /viewers is the sole credential grant.
    const commonNegotiation = {
      sessionId,
      desktopEnabled: settings.sandboxDesktopEnabled,
      // Human take-control: when the desktop is available + this policy is on
      // (default), the cell is mode "interactive" — the noVNC viewer drives :0
      // (x11vnc runs without -viewonly). Off → mode "read-only" (client disables
      // take-control). Agent interaction uses managed ComputerSession tools.
      desktopInteractive: settings.sandboxDesktopInteractive,
      // Graceful degrade when scoped stream credentials cannot be minted.
      streamTokenSecretAvailable: !streamTokenDegraded(settings),
      desktopAcknowledged: acknowledged,
      shared,
      sharedSessionIds: visibleSharedSessionIds,
      terminalEnabled: settings.sandboxTerminalEnabled,
    } as const;

    let capabilities;
    if (selfhostedActive && activeSandbox.enrollmentId) {
      const [enrollment, liveConnection] = await Promise.all([
        getEnrollment(db, grant, activeSandbox.enrollmentId),
        getLiveEnrollmentConnection(db, grant, activeSandbox.enrollmentId),
      ]);
      const reportedWorkspaceRoot = liveConnection?.workspaceRoot ?? enrollment?.workspaceRoot;
      const effectiveWorkspaceRoot = reportedWorkspaceRoot
        ? resolveConnectedMachineWorkspaceRoot(reportedWorkspaceRoot, session.workingDir)
        : null;
      let probeResponded = false;
      if (liveConnection?.connectionInstanceId) {
        const machine = new SelfhostedSession({
          workspaceId: activeSandbox.workspaceId,
          agentId: liveConnection.id,
          connectionInstanceId: liveConnection.connectionInstanceId,
          // Capability negotiation only pings, so a pre-root agent may still
          // report upgrade guidance without exposing a false filesystem root.
          workspaceRoot: effectiveWorkspaceRoot ?? liveConnection.workspaceRoot ?? "/",
          controlRpc: new NatsControlRpc(async () => bus.getRequestConnection()),
          relay: relayConfigFromSettings(settings),
          epoch: session.activeEpoch,
          timeoutMs: settings.sandboxSelfhostedControlTimeoutMs,
        });
        try {
          probeResponded = await machine.ping();
        } catch {
          probeResponded = false;
        }
      }
      capabilities = await negotiateSelfhostedCapabilities({
        ...commonNegotiation,
        os: enrollment?.os ?? session.sandboxOs,
        leaseEpoch: session.activeEpoch,
        enrollment:
          enrollment && effectiveWorkspaceRoot
            ? { ...enrollment, workspaceRoot: effectiveWorkspaceRoot }
            : enrollment,
        probeResponded,
      });
    } else {
      capabilities = negotiateCapabilities({
        ...commonNegotiation,
        backend: session.sandboxBackend as SandboxBackend,
        os: session.sandboxOs,
        liveness: lease?.liveness ?? "cold",
        leaseEpoch: lease?.leaseEpoch ?? 0,
        workspaceGeneration: lease?.workspaceGeneration ?? null,
        archiveGeneration: lease?.archiveGeneration ?? null,
        archiveComplete: lease?.archiveComplete ?? false,
      });
    }

    const repositoryRoots = [
      ...new Set(
        session.resources.flatMap((resource) =>
          resource.kind === "repository" && typeof resource.mountPath === "string"
            ? [resource.mountPath.replace(/^\/+|\/+$/g, "")]
            : [],
        ),
      ),
    ].filter(Boolean);

    // SWAP-CASE desktop transport (BOTH directions): negotiateCapabilities keyed on
    // the HOME backend, but the pixel plane actually runs on the ACTIVE sandbox — and
    // the two backends use DIFFERENT wire transports. The advertised transport MUST
    // match where mintDesktopStream routed the pixels (relay IFF the active sandbox is
    // a selfhosted machine), or the client picks the wrong renderer and the socket
    // closes before it opens:
    //   • modal-HOME swapped ONTO a selfhosted machine: negotiate says vnc-ws, but the
    //     machine's desktop is the RELAY framebuffer (PNG-per-frame) → flip to
    //     relay-frames/frames. (#171)
    //   • selfhosted-HOME swapped AWAY to the cloud group box (activeSandboxId=null OR a
    //     non-selfhosted active sandbox): negotiate says relay-frames (home=selfhosted),
    //     but there is NO relay producer on the Modal box → the client hangs on a dead
    //     relay socket ("desktop stream closed before it opened"). Flip to the Modal
    //     noVNC/RFB tunnel (vnc-ws/novnc). This is the mirror of #171 and the missing
    //     half that this fixes.
    // The single invariant: advertise relay-frames IFF (activeSandboxId set AND the
    // active sandbox kind is "selfhosted") — EXACTLY mintDesktopStream's routing. When
    // the desktop is available we set the transport from the ACTIVE sandbox in one
    // place (resolveActiveDesktopTransport), covering BOTH swap directions.
    let responseCapabilities = {
      ...capabilities,
      FileSystem: {
        ...capabilities.FileSystem,
        root: selfhostedActive
          ? capabilities.FileSystem.root
          : selectBackend(
              (activeSandbox?.kind === "modal"
                ? "modal"
                : session.sandboxBackend === "selfhosted" &&
                    settings.sandboxBackend !== "selfhosted" &&
                    settings.sandboxBackend !== "none"
                  ? settings.sandboxBackend
                  : session.sandboxBackend) as SandboxBackend,
            ).workspaceRoot,
      },
      Git: {
        ...capabilities.Git,
        repos: capabilities.Git.available ? repositoryRoots : [],
      },
    };
    if (capabilities.DesktopStream.transport !== null) {
      // A compute group box serves its agent's relay framebuffer, like a
      // Connected Machine; a Modal swap target keeps noVNC.
      const computeGroupActive =
        activeSandbox === null &&
        managedSessionGroupBackend(settings.sandboxBackend, session.sandboxBackend) === "compute";
      const wire = resolveActiveDesktopTransport(
        selfhostedActive || computeGroupActive,
        settings.sandboxDesktopInteractive !== false,
      );
      responseCapabilities = {
        ...responseCapabilities,
        DesktopStream: { ...capabilities.DesktopStream, ...wire },
      };
    }
    if (selfhostedActive) {
      const currentPointer = await readActiveSandbox(db, workspaceId, sessionId);
      if (
        !currentPointer ||
        currentPointer.activeSandboxId !== session.activeSandboxId ||
        currentPointer.activeEpoch !== session.activeEpoch ||
        currentPointer.workingDir !== session.workingDir
      ) {
        throw new ApiHttpError(409, {
          code: "conflict",
          message: "sandbox route changed while capabilities were being negotiated; retry",
          retryable: true,
        });
      }
    }
    return c.json(responseCapabilities);
  });

  // POST .../stream-capabilities/acknowledge — record the calling principal's
  // acknowledgment of the un-redacted pixel plane (and, when shared, the
  // shared-exposure disclosure). Reuses the acknowledgment machinery — gated on
  // stream:acknowledge, no new permission. Until this is recorded the
  // desktop-stream (viewer attach) path returns 409 (P3.2 consent gate).
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/stream-capabilities/acknowledge",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "stream:acknowledge");
      assertOwnershipEnabled();
      const sessionId = c.req.param("sessionId");
      const session = await getSession(db, workspaceId, sessionId);
      if (!session) {
        throw new HTTPException(404, { message: "session not found" });
      }
      const parsed = parseRequestBody(
        AcknowledgeStreamRequest,
        await c.req.json().catch(() => ({})),
        { status: 400, message: "invalid stream acknowledgment request" },
      );
      const recorded = await recordStreamAcknowledgment(db, {
        accountId: grant.accountId,
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        subjectId: grant.subjectId,
        acknowledgeUnredacted: parsed.acknowledgeUnredacted,
        acknowledgeShared: parsed.acknowledgeShared,
      });
      return c.json({
        acknowledged: recorded.acknowledgedUnredacted,
        acknowledgedShared: recorded.acknowledgedShared,
      });
    },
  );

  // POST .../viewers — acquire a viewer holder on the desktop-stream (un-redacted
  // pixel) path. Gated on stream:view (strictly broader than sessions:read: the
  // pixel plane is un-redacted). THE CONSENT GATE: until the calling principal
  // has acknowledged the un-redacted plane this returns 409
  // stream_acknowledgment_required; when the box is shared and the shared-exposure
  // disclosure is not acknowledged it returns 409 shared_acknowledgment_required.
  // Only after consent does it acquire the holder (spinning the box up in-process
  // when cold).
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/viewers", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    // Authenticate and bind the workspace before parsing. The requested plane
    // determines the narrower permission below: terminal-only holders must not
    // require the strictly broader un-redacted Desktop permission.
    const grant = await requireAccessGrant(c, deps, workspaceId);
    assertOwnershipEnabled();
    const sessionId = c.req.param("sessionId");
    const session = await getSession(db, workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    const parsed = parseRequestBody(AttachViewerRequest, await c.req.json().catch(() => ({})), {
      status: 400,
      message: "invalid viewer attach request",
    });
    // Resolve exact requested planes before authorization. Empty and
    // `desktop:false` v1 bodies remain terminal-only during rolling upgrades;
    // either new plane flag selects exact semantics. This closes desktop→terminal
    // privilege bleed and lets file edits avoid unrelated terminal bearers.
    const wantDesktop = parsed.desktop ?? false;
    const wantFiles = parsed.files ?? false;
    const hasExactPlaneSet = parsed.terminal !== undefined || parsed.files !== undefined;
    // v1 clients sent only `desktop:false` for both terminal and file warming;
    // retain its terminal-only grant during rolling upgrades. Presence of either
    // v2 flag switches to exact-plane semantics.
    const wantTerminal = parsed.terminal ?? (!hasExactPlaneSet && !wantDesktop);
    if (!wantDesktop && !wantTerminal && !wantFiles) {
      throw new HTTPException(400, {
        message: "viewer attach requires a live plane",
      });
    }
    await requireViewerPlanes(grant, workspaceId, session, {
      desktop: wantDesktop,
      terminal: wantTerminal,
      files: wantFiles,
    });
    // SELFHOSTED ACTIVE: when the session's active sandbox is selfhosted, skip
    // attachViewer (it warms the Modal group box — the wrong target). Synthesize a
    // result shaped like ViewerAttachResult and mint relay cells directly.
    const activeSandbox = session.activeSandboxId
      ? await getSandbox(
          db,
          { accountId: grant.accountId, workspaceId, subjectId: grant.subjectId },
          session.activeSandboxId,
        )
      : null;
    const selfhostedActive = activeSandbox?.kind === "selfhosted";

    const renewal = parsed.renewsStreamTokens ? { renewsStreamTokens: true } : {};
    let stream: DesktopStreamMint | null = null;
    let terminal: TerminalStreamMint | null = null;

    let result: Awaited<ReturnType<typeof attachViewer>>;
    if (selfhostedActive) {
      const viewerId = parsed.viewerId ?? crypto.randomUUID();
      result = {
        viewerId,
        liveness: "warm",
        leaseEpoch: session.activeEpoch,
        workspaceGeneration: null,
        archiveGeneration: null,
        archiveComplete: false,
        sandboxGroupId: session.sandboxGroupId,
        viewerHeartbeatIntervalMs: viewerHeartbeatIntervalMs(settings),
        viewerIdleDrainMs: viewerIdleDrainMs(settings),
        dataPlaneUrl: null,
      };
      if (
        ((wantDesktop && settings.sandboxDesktopEnabled) ||
          (wantTerminal && settings.sandboxTerminalEnabled)) &&
        !streamTokenDegraded(settings)
      ) {
        if (wantDesktop && settings.sandboxDesktopEnabled) {
          stream = await mintDesktopStream(viewerServices, {
            ...renewal,
            accountId: grant.accountId,
            workspaceId,
            resourceSubjectId: grant.subjectId,
            resourceSubjectDelegated: grant.metadata?.delegated === true,
            session,
            viewerId,
            // No Modal lease for selfhosted-active; the mint routes to the relay.
          });
        }
        if (wantTerminal && settings.sandboxTerminalEnabled) {
          terminal = await mintTerminalStream(viewerServices, {
            ...renewal,
            accountId: grant.accountId,
            workspaceId,
            resourceSubjectId: grant.subjectId,
            resourceSubjectDelegated: grant.metadata?.delegated === true,
            session,
            viewerId,
            // terminal:attach (required above) is the interactive grant: the
            // token may type into the PTY, independent of desktop control.
            terminalInput: hasPermission(grant.permissions, "terminal:attach"),
            // No Modal lease for selfhosted-active; the mint routes to the relay.
          });
        }
      }
    } else {
      try {
        // The attach bounds its own lifecycle wait, so the server idle timeout
        // must not cut it (that abort would then read as a client disconnect).
        result = await withoutRequestIdleTimeout(c, () =>
          attachViewer(viewerServices, {
            accountId: grant.accountId,
            workspaceId,
            session,
            viewerSubjectId: grant.subjectId,
            grant,
            waitSignal: c.req.raw.signal,
            ...(parsed.viewerId ? { viewerId: parsed.viewerId } : {}),
            ...viewerInteractionAgeFor(c.req.raw, grant, parsed.lastInteractionAgeMs),
          }),
        );
      } catch (error) {
        // A caller that disconnects while the attach waits on a lifecycle
        // transition cancels that wait through `waitSignal`. That is a client
        // disconnect, not a server failure: answer with the client-gone
        // convention (mcp/request-abort.ts), 499 and no body.
        if (c.req.raw.signal.aborted) return new Response(null, { status: 499 });
        throw error;
      }

      // A caller that went away after its holder was created (it cold-started
      // the box, or closed the tab during the mint) never learns the viewer id,
      // so it cannot detach: release that holder here, as a client detach
      // would, so the box can stop instead of staying warm until the reaper.
      const attachedViewerId = result.viewerId;
      const releaseAbandonedViewer = async (): Promise<Response> => {
        await detachViewer(
          { db, settings },
          {
            accountId: grant.accountId,
            workspaceId,
            sandboxGroupId: session.sandboxGroupId,
            viewerId: attachedViewerId,
          },
        ).catch(() => undefined);
        return new Response(null, { status: 499 });
      };
      if (c.req.raw.signal.aborted) return await releaseAbandonedViewer();

      // P4.2 — the viewer now holds a WARM box; mint the real pixel cell IN-PROCESS
      // (resume by id → ensureDisplayStack → exposeStreamPort) scoped to THIS
      // viewer holder, record data_plane_url, and fold the live address into the
      // response. A degraded mint (no secret / headless / display-stack or tunnel
      // failure) leaves dataPlaneUrl null — the client falls back to Channel-A. The
      // box is warm here (attachViewer spun it up or attached), so the handshake's
      // never-spin-up rule does not apply.
      try {
        if (
          ((wantDesktop && settings.sandboxDesktopEnabled) ||
            (wantTerminal && settings.sandboxTerminalEnabled)) &&
          !streamTokenDegraded(settings)
        ) {
          const lease = await readGroupLease(
            { db, settings },
            { workspaceId, sandboxGroupId: session.sandboxGroupId },
          );
          if (lease) {
            // Mint only explicitly authorized plane credentials. The shared holder
            // supplies liveness; it is not itself authority for another plane.
            if (wantDesktop && settings.sandboxDesktopEnabled) {
              stream = await mintDesktopStream(viewerServices, {
                ...renewal,
                accountId: grant.accountId,
                workspaceId,
                resourceSubjectId: grant.subjectId,
                resourceSubjectDelegated: grant.metadata?.delegated === true,
                session,
                viewerId: result.viewerId,
                lease,
              });
            }
            if (wantTerminal && settings.sandboxTerminalEnabled) {
              terminal = await mintTerminalStream(viewerServices, {
                ...renewal,
                accountId: grant.accountId,
                workspaceId,
                resourceSubjectId: grant.subjectId,
                resourceSubjectDelegated: grant.metadata?.delegated === true,
                session,
                viewerId: result.viewerId,
                terminalInput: hasPermission(grant.permissions, "terminal:attach"),
                lease,
              });
            }
          }
        }
      } catch (error) {
        if (c.req.raw.signal.aborted) return await releaseAbandonedViewer();
        throw error;
      }
      if (c.req.raw.signal.aborted) return await releaseAbandonedViewer();
    }
    const response = {
      ...result,
      dataPlaneUrl: stream?.url ?? null,
      streamToken: stream?.token ?? null,
      streamExpiresAt: stream?.expiresAt ?? null,
      resolution: stream?.resolution ?? null,
      // Transport MUST match where the pixels were minted: a selfhosted-active box
      // serves the RELAY framebuffer (relay-frames/frames), a Modal box serves noVNC
      // (vnc-ws/novnc). Hardcoding vnc-ws here handed a machine's relay URL to the
      // noVNC renderer (and vice-versa on the swap-away case) → "closed before it
      // opened". Key off the SAME selfhostedActive the mint routed on.
      transport: stream
        ? selfhostedActive
          ? ("relay-frames" as const)
          : ("vnc-ws" as const)
        : null,
      client: stream ? (selfhostedActive ? ("frames" as const) : ("novnc" as const)) : null,
      // The REAL PTY terminal address (pty-ws), null when degraded.
      terminalUrl: terminal?.url ?? null,
      terminalToken: terminal?.token ?? null,
      terminalExpiresAt: terminal?.expiresAt ?? null,
      terminalTransport: terminal?.transport ?? null,
    } satisfies AttachViewerResponse;
    return c.json(response, 201);
  });

  // POST .../viewers/:viewerId/renew-streams — new tokens for the relay streams this
  // viewer already has open, after the same access check as opening them. The caller
  // presents the tokens it holds; the new ones are for exactly those channels. It
  // does not reach the machine: attaching again would open a second stream there.
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/viewers/:viewerId/renew-streams",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId);
      requireViewerLifecyclePermission(grant);
      assertOwnershipEnabled();
      const sessionId = c.req.param("sessionId");
      const session = await getSession(db, workspaceId, sessionId);
      if (!session) {
        throw new HTTPException(404, { message: "session not found" });
      }
      const held = parseRequestBody(
        RenewViewerStreamsRequest,
        await c.req.json().catch(() => ({})),
        { status: 400, message: "stream renewal requires a held stream token" },
      );
      await requireViewerPlanes(grant, workspaceId, session, {
        desktop: held.streamToken !== undefined,
        terminal: held.terminalToken !== undefined,
      });
      const renewed: RenewViewerStreamsResponse = await renewViewerStreams(viewerServices, {
        accountId: grant.accountId,
        workspaceId,
        session,
        viewerId: c.req.param("viewerId"),
        subjectId: grant.subjectId,
        subjectDelegated: grant.metadata?.delegated === true,
        ...held,
      });
      return c.json(renewed);
    },
  );

  // POST .../viewers/:viewerId/heartbeat — refresh the holder TTL (epoch-fenced).
  // A holder may belong to any exact live plane. Lifecycle control accepts any
  // permission that could have minted it; the unguessable holder id and workspace
  // grant remain the ownership boundary.
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/viewers/:viewerId/heartbeat",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId);
      requireViewerLifecyclePermission(grant);
      assertOwnershipEnabled();
      const sessionId = c.req.param("sessionId");
      const sessionNotFound = () => new HTTPException(404, { message: "session not found" });
      let parsed: z.output<typeof ViewerHeartbeatRequest>;
      try {
        parsed = parseRequestBody(ViewerHeartbeatRequest, await c.req.json().catch(() => ({})), {
          status: 400,
          message: "viewer heartbeat requires { leaseEpoch }",
        });
      } catch (error) {
        // A missing session still answers 404 before a malformed body's 400.
        if (!(await getSession(db, workspaceId, sessionId))) throw sessionNotFound();
        throw error;
      }
      // The session lookup and the heartbeat share one transaction.
      const alive = await heartbeatSessionViewer(
        { db, settings },
        {
          accountId: grant.accountId,
          workspaceId,
          sessionId,
          viewerId: c.req.param("viewerId"),
          expectedEpoch: parsed.leaseEpoch,
          ...viewerInteractionAgeFor(c.req.raw, grant, parsed.lastInteractionAgeMs),
        },
      );
      if (alive === null) throw sessionNotFound();
      return c.json({ alive });
    },
  );

  // DELETE .../viewers/:viewerId — release the holder (idempotent).
  app.delete("/v1/workspaces/:workspaceId/sessions/:sessionId/viewers/:viewerId", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const grant = await requireAccessGrant(c, deps, workspaceId);
    requireViewerLifecyclePermission(grant);
    assertOwnershipEnabled();
    const sessionId = c.req.param("sessionId");
    const session = await getSession(db, workspaceId, sessionId);
    if (!session) {
      throw new HTTPException(404, { message: "session not found" });
    }
    await detachViewer(
      { db, settings },
      {
        accountId: grant.accountId,
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        viewerId: c.req.param("viewerId"),
      },
    );
    return c.body(null, 204);
  });

  // POST .../viewers/:viewerId/revoke — OD-6 v1 revocation. Drops the named
  // viewer's holder from the GROUP lease so refcount recomputes; the box drains
  // iff nothing else holds it (a turn-held or other-viewer-held box survives —
  // group-refcount liveness). Gated on stream:view (no new permission). The
  // live-RFB force-disconnect of an already-open socket is a P4 follow-up; the
  // holder-drop (so the box can drain) is the v1 deliverable.
  app.post(
    "/v1/workspaces/:workspaceId/sessions/:sessionId/viewers/:viewerId/revoke",
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const grant = await requireAccessGrant(c, deps, workspaceId, "stream:view");
      assertOwnershipEnabled();
      const sessionId = c.req.param("sessionId");
      const session = await getSession(db, workspaceId, sessionId);
      if (!session) {
        throw new HTTPException(404, { message: "session not found" });
      }
      const result = await revokeViewer(db, {
        accountId: grant.accountId,
        workspaceId,
        sandboxGroupId: session.sandboxGroupId,
        viewerId: c.req.param("viewerId"),
        idleGraceMs: settings.sandboxIdleGraceMs,
      });
      // null ⇒ the lease was already cold-and-reaped (revoke is an idempotent no-op).
      return c.json({
        liveness: result?.liveness ?? null,
        refcount: result?.refcount ?? null,
      });
    },
  );
}
