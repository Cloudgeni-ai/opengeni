import type { ApiRouteDeps } from "@opengeni/core";
import {
  type AgentHeldBrowserSession,
  getBrowserSessionControlRecord,
  listAgentHeldBrowserSessions,
  readLease,
} from "@opengeni/db";
import type { Hono } from "hono";
import type { InteractionSecretsPort } from "../interaction-secrets";
import { registerBrowserActionRoutes } from "./browser-sessions/actions";
import { createActiveBrowserControllers } from "./browser-sessions/active-controllers";
import { registerBrowserAuthRunRoutes } from "./browser-sessions/auth-runs";
import { registerBrowserCollectionRoutes } from "./browser-sessions/collection";
import {
  registerBrowserDownloadRoutes,
  registerBrowserRecordingRoutes,
} from "./browser-sessions/downloads";
import { BROWSER_HOLD_RENEWAL_MS, type BrowserHoldRenewal } from "./browser-sessions/hold-renewal";
import {
  registerBrowserEndRoutes,
  registerBrowserLifecycleRoutes,
} from "./browser-sessions/lifecycle";
import {
  registerBrowserObservationRoutes,
  registerBrowserOperationRoutes,
} from "./browser-sessions/observation";
import { createBrowserPlacements } from "./browser-sessions/placements";
import {
  type BrowserHoldCaller,
  type BrowserPlacement,
  connectController,
  interactionFailure,
  requireSourceSession,
} from "./browser-sessions/requests";
import { createBrowserSuspension } from "./browser-sessions/suspension";
import { registerBrowserTargetRoutes } from "./browser-sessions/targets";
import { registerBrowserWorkingCopyRoutes } from "./browser-sessions/working-copy";

export {
  browserFileAuthoritySubjectId,
  requireAuthorizedBrowserUploadFiles,
  stageBrowserUploadFiles,
  browserUploadFilename,
} from "./browser-sessions/actions";
export { browserCreateInput } from "./browser-sessions/collection";
export { createBrowserExportUpload } from "./browser-sessions/downloads";
export {
  browserTabDiagnosisError,
  agentBrowserClosingNotice,
  browserRouteError,
} from "./browser-sessions/errors";
export * from "./browser-sessions/hold-renewal";
export {
  parseBrowserScreenshotOptions,
  browserScreenshotError,
  browserScreenshotResponse,
} from "./browser-sessions/observation";
export {
  browserNeedsStandaloneDisplayStack,
  interactionActorForGrant,
} from "./browser-sessions/requests";
export { withInitialView } from "./browser-sessions/targets";

/** At most this many browsers are renewed per pass, most recently used first. */
const BROWSER_HOLD_RENEWAL_LIMIT = 500;

/** Renewals sent at once. */
const BROWSER_HOLD_RENEWAL_CONCURRENCY = 8;

/** How long one renewal may take to reach its controller. */
const BROWSER_HOLD_REQUEST_TIMEOUT_MS = 30_000;

export function registerBrowserSessionRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  options: { interactionSecrets?: InteractionSecretsPort | null } = {},
): { renewBrowserHolds: () => Promise<BrowserHoldRenewal> } {
  const placements = createBrowserPlacements(deps, options);
  const controllers = createActiveBrowserControllers(deps, placements);
  const suspension = createBrowserSuspension(deps, placements, controllers);
  const { withBrowserPlacement, cachedBrowserPlacement } = placements;
  registerBrowserCollectionRoutes(app, deps, placements, suspension);
  registerBrowserTargetRoutes(app, deps, placements, controllers);
  registerBrowserDownloadRoutes(app, deps, placements, controllers);
  registerBrowserRecordingRoutes(app, deps, placements, controllers);
  registerBrowserObservationRoutes(app, deps, placements, controllers);
  registerBrowserActionRoutes(app, deps, placements, controllers);
  registerBrowserAuthRunRoutes(app, deps, placements, controllers);
  registerBrowserOperationRoutes(app, deps, placements, controllers);
  registerBrowserLifecycleRoutes(app, deps, placements, controllers, suspension);
  registerBrowserWorkingCopyRoutes(app, deps, placements, controllers);
  registerBrowserEndRoutes(app, deps, placements);
  /**
   * Renews the hold on every browser an agent session holds right now (see
   * `listAgentHeldBrowserSessions`): each controller keeps its browser
   * running, page state and all, at least `BROWSER_HOLD_RENEWAL_MS` after
   * its renewal is sent (capped by the controller at `BROWSER_WAIT_HOLD_MAX_MS` after
   * the browser's last use). Stateless: every pass asks the database which
   * browsers are held, so a later turn that never touches the browser is held
   * again, and once the session neither works nor waits the renewals stop and
   * the hold lapses. Holds only extend, so overlapping passes (one per API
   * process) cannot shorten one. Advisory and best effort: it never launches,
   * recovers or counts as a use of a browser, never starts a sandbox, and a
   * browser it cannot reach keeps its plain idle release.
   */
  async function renewBrowserHolds(): Promise<BrowserHoldRenewal> {
    const browsers = await listAgentHeldBrowserSessions(deps.db, {
      limit: BROWSER_HOLD_RENEWAL_LIMIT,
    });
    const renewal: BrowserHoldRenewal = {
      listed: browsers.length,
      held: 0,
      capped: browsers.length >= BROWSER_HOLD_RENEWAL_LIMIT,
    };
    let next = 0;
    const renewNext = async (): Promise<void> => {
      for (let browser = browsers[next++]; browser; browser = browsers[next++]) {
        if (await sendBrowserHold(browser)) renewal.held += 1;
      }
    };
    await Promise.all(Array.from({ length: BROWSER_HOLD_RENEWAL_CONCURRENCY }, renewNext));
    return renewal;
  }

  /** One browser's renewal; whether its controller holds it. Failures are
   * logged, never thrown. */
  async function sendBrowserHold(browser: AgentHeldBrowserSession): Promise<boolean> {
    try {
      return await holdBrowser(
        {
          hold: "browser.hold",
          accountId: browser.accountId,
          subjectId: browser.routeSubjectId,
        },
        browser.workspaceId,
        browser.browserSessionId,
      );
    } catch (error) {
      console.warn("browser.hold_failed", {
        workspaceId: browser.workspaceId,
        browserSessionId: browser.browserSessionId,
        failure: interactionFailure(error),
      });
      return false;
    }
  }

  async function holdBrowser(
    caller: BrowserHoldCaller,
    workspaceId: string,
    browserSessionId: string,
  ): Promise<boolean> {
    const record = await getBrowserSessionControlRecord(deps.db, {
      accountId: caller.accountId,
      workspaceId,
      browserSessionId,
    });
    const binding = record.session.controller;
    if (record.session.lifecycle !== "active" || !binding) return false;
    const signal = AbortSignal.timeout(BROWSER_HOLD_REQUEST_TIMEOUT_MS);
    const hold = async (placement: BrowserPlacement): Promise<boolean> =>
      // Never touches the browser's own last use: the cap counts from it.
      // The hold's end counts from the moment it is sent, so a pass slowed
      // by other controllers or by routing never sends one already over.
      await connectController(deps, caller, record, placement).holdForWait(
        { browserSessionId, controllerGeneration: binding.controllerGeneration },
        new Date(Date.now() + BROWSER_HOLD_RENEWAL_MS),
      );
    const cached = await cachedBrowserPlacement(record);
    if (cached) return await hold(cached);
    // Every other route reaches the controller as a person: with none, the
    // browser keeps its plain idle release.
    if (caller.subjectId === null) return false;
    const placement = record.session.placement;
    if (placement.kind === "sandbox_group" || placement.kind === "external_provider") {
      // Only a box that is already running: a hold never starts one.
      const sandboxGroupId = record.controllerHostSandboxGroupId;
      const lease = sandboxGroupId
        ? await readLease(deps.db, record.session.workspaceId, sandboxGroupId)
        : null;
      if (
        !lease ||
        (lease.liveness !== "warm" && lease.liveness !== "draining") ||
        lease.instanceId !== binding.placementInstanceId
      ) {
        return false;
      }
    }
    const sourceSession = await requireSourceSession(deps, workspaceId, record.sourceSessionId);
    if (
      placement.kind === "connected_machine" &&
      sourceSession.activeSandboxId !== placement.sandboxId
    ) {
      return false;
    }
    return await withBrowserPlacement(
      sourceSession,
      { ...caller, subjectId: caller.subjectId },
      placement,
      record.deviceWorkspaceId,
      binding.placementInstanceId,
      "browser.hold",
      signal,
      hold,
    );
  }

  return { renewBrowserHolds };
}
