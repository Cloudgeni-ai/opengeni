import {
  type AccessGrant,
  type Session,
  type SessionAuthorizationOperation,
  browserSessionStorageMode,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  type ResolvedSessionAuthorization,
  withSessionAuthorizationReadReuse,
} from "@opengeni/core";
import {
  type BrowserSessionControlRecord,
  BrowserSessionStateError,
  getBrowserSessionControlRecord,
  getUnusedBrowserRemovalMessage,
  markEphemeralBrowserSessionLost,
  recordBrowserSessionDisplay,
  recordLeaseControllerDataPlaneUrl,
  touchBrowserSessionController,
} from "@opengeni/db";
import {
  type BrowserControlClient,
  BrowserControlRequestError,
  isMissingBrowserControllerSession,
} from "@opengeni/runtime/sandbox";
import type { Context } from "hono";
import { deriveBrowserSessionControllerTokens } from "../../browser-controller-authority";
import {
  isRetryableControllerTransport,
  withControllerTransportRecovery,
} from "../../controller-data-plane";
import { interactionControlRequestFor } from "../../http/interaction-control-error";
import type { InteractionRouteStages } from "../../interaction-route-stages";
import type { ChannelAOperation } from "../../sandbox/channel-a/types";
import { browserRouteError } from "./errors";
import { type BrowserPlacements, ensureLinkedComputerController } from "./placements";
import {
  type BrowserPlacement,
  authorizeSourceSession,
  browserAuthorityRoot,
  browserRouteSession,
  browserRuntimeTransport,
  connectController,
  ensureHeadedBrowserDisplayStack,
  interactionFailure,
  provisionController,
  releaseInteractionHolder,
  requestOrigin,
  requireSourceSession,
  sameInteractionPlacement,
  sourcePlacementElsewhereApiError,
} from "./requests";
import { resolveActiveBrowserNetworkRouteLaunch } from "./restore";

async function recoverActiveBrowserController(
  routeDeps: ApiRouteDeps,
  grant: AccessGrant,
  record: BrowserSessionControlRecord,
  binding: NonNullable<BrowserSessionControlRecord["session"]["controller"]>,
  placement: BrowserPlacement,
  client: BrowserControlClient,
  tokens: ReturnType<typeof deriveBrowserSessionControllerTokens>,
  authorizationOperation: SessionAuthorizationOperation,
): Promise<void> {
  if (browserSessionStorageMode(record.session) === "ephemeral_context") {
    throw new BrowserSessionStateError(
      "Ephemeral browser context was lost; create a new BrowserSession. Its identity and operations cannot be restored or replayed.",
    );
  }
  const transport = browserRuntimeTransport(record.session, placement.transport);
  const recoverWorkingDirectory =
    transport.kind === "managed" &&
    transport.engine === "chromium" &&
    !transport.ephemeralPartition &&
    browserSessionStorageMode(record.session) === "private_profile";
  if (recoverWorkingDirectory) {
    // Missing controller memory cannot admit a stale source, token, placement
    // or route snapshot. Reuse the existing durable authority before recovery.
    await authorizeSourceSession(routeDeps, grant, record.sourceSessionId, authorizationOperation);
    const current = await getBrowserSessionControlRecord(routeDeps.db, {
      accountId: grant.accountId,
      workspaceId: record.session.workspaceId,
      browserSessionId: record.session.id,
    });
    if (
      current.sourceSessionId !== record.sourceSessionId ||
      current.session.lifecycle !== "active" ||
      current.session.controller?.controllerGeneration !== binding.controllerGeneration ||
      current.session.controller.placementInstanceId !== placement.placementInstanceId ||
      current.session.controller.controllerId !== binding.controllerId ||
      current.tokenGeneration !== record.tokenGeneration ||
      !sameInteractionPlacement(current.session.placement, record.session.placement) ||
      current.session.driverId !== record.session.driverId ||
      current.session.engine !== record.session.engine ||
      current.session.headless !== record.session.headless ||
      current.session.linkedComputerSessionId !== record.session.linkedComputerSessionId ||
      current.session.networkRouteId !== record.session.networkRouteId ||
      JSON.stringify(current.networkRouteAuthority) !== JSON.stringify(record.networkRouteAuthority)
    ) {
      throw new BrowserSessionStateError("BrowserSession controller authority changed");
    }
    if (record.session.placement.kind === "connected_machine") {
      const source = await browserRouteSession(
        routeDeps,
        grant,
        record,
        await requireSourceSession(routeDeps, record.session.workspaceId, record.sourceSessionId),
        authorizationOperation,
      );
      if (source.activeSandboxId !== record.session.placement.sandboxId) {
        throw sourcePlacementElsewhereApiError(
          "browser_session",
          record.session.placement.sandboxId,
        );
      }
    }
  }
  const linkedComputer = await ensureLinkedComputerController(
    routeDeps,
    grant,
    record.session,
    placement,
    client,
  );
  const networkRoute = await resolveActiveBrowserNetworkRouteLaunch({
    deps: routeDeps,
    grant,
    record,
    placement: placement.placement,
  });
  try {
    await ensureHeadedBrowserDisplayStack(
      placement.session,
      record.session.headless,
      linkedComputer !== null,
    );
    if (
      recoverWorkingDirectory &&
      !(await touchBrowserSessionController(routeDeps.db, {
        accountId: grant.accountId,
        workspaceId: record.session.workspaceId,
        browserSessionId: record.session.id,
        controllerGeneration: binding.controllerGeneration,
        usedByPerson: usedByPerson(grant),
      }))
    ) {
      throw new BrowserSessionStateError("BrowserSession controller authority changed");
    }
    const recovered = await client.createSession({
      browserSessionId: record.session.id,
      controllerGeneration: binding.controllerGeneration,
      tokenGeneration: record.tokenGeneration,
      ...tokens,
      headed: !record.session.headless,
      transport,
      ...(recoverWorkingDirectory ? { recoverExistingWorkingDirectory: true } : {}),
      ...(linkedComputer ? { linkedComputer } : {}),
      ...(networkRoute ? { networkRoute } : {}),
    });
    // A relaunch can land in another environment (for example after the
    // agent restarted outside the desktop session), so store the display
    // this launch reports rather than keeping the previous one. The browser
    // is already recovered, so a failed write only leaves the old report.
    await recordBrowserSessionDisplay(routeDeps.db, {
      accountId: grant.accountId,
      workspaceId: record.session.workspaceId,
      browserSessionId: record.session.id,
      controllerGeneration: binding.controllerGeneration,
      display: recovered.display ?? null,
    }).catch((error: unknown) => {
      console.warn("browser.recovered_display_record_failed", {
        browserSessionId: record.session.id,
        controllerGeneration: binding.controllerGeneration,
        failure: interactionFailure(error),
      });
    });
  } catch (error) {
    console.error("browser controller recovery failed", {
      browserSessionId: record.session.id,
      controllerGeneration: binding.controllerGeneration,
      failure: interactionFailure(error),
    });
    throw error;
  }
}

/** Whether anyone but an agent is using the browser. An agent's own attempt is
 * never a person, also when it works for one. An app or API key counts as a
 * person, because its purpose is unknown and this only keeps the browser. */
function usedByPerson(grant: AccessGrant): boolean {
  return grant.principalKind !== "agent_attempt";
}

/** Runs work against a session's live controller, recovering one that restarted. */
export function createActiveBrowserControllers(deps: ApiRouteDeps, placements: BrowserPlacements) {
  const { withBrowserPlacement, cachedBrowserPlacement, cacheBrowserControllerPlacement } =
    placements;
  async function withActiveBrowserController<T>(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    browserSessionId: string,
    authorizationOperation: SessionAuthorizationOperation,
    channelOperation: ChannelAOperation,
    callback: ActiveBrowserControllerCallback<T>,
    recoverMissing = true,
    stages?: InteractionRouteStages,
  ): Promise<T> {
    // The source-session check and the machine-route check that follows it
    // prove the same live agent attempt; they share those reads. Everything
    // from the controller call onward reads fresh.
    return await withSessionAuthorizationReadReuse((authorizationReads) =>
      withActiveBrowserControllerReads(
        context,
        grant,
        workspaceId,
        browserSessionId,
        authorizationOperation,
        channelOperation,
        callback,
        recoverMissing,
        stages,
        authorizationReads,
      ),
    );
  }

  async function withActiveBrowserControllerReads<T>(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    browserSessionId: string,
    authorizationOperation: SessionAuthorizationOperation,
    channelOperation: ChannelAOperation,
    callback: ActiveBrowserControllerCallback<T>,
    recoverMissing: boolean,
    stages: InteractionRouteStages | undefined,
    authorizationReads: { handOffToToolDispatch(): void },
  ): Promise<T> {
    try {
      const record = await getBrowserSessionControlRecord(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        browserSessionId,
      });
      stages?.mark("record");
      // A Connected Machine (or any placement without a cached controller URL)
      // always needs the source session; read it alongside authorization. A
      // denial still wins, and the session is only used once authorized.
      const sourceSessionNeeded =
        record.session.placement?.kind === "connected_machine" ||
        !record.controllerHostSandboxGroupId;
      const [authorized, sourceRead] = await Promise.allSettled([
        authorizeSourceSession(deps, grant, record.sourceSessionId, authorizationOperation),
        sourceSessionNeeded
          ? requireSourceSession(deps, workspaceId, record.sourceSessionId)
          : Promise.resolve(null),
      ]);
      if (authorized.status === "rejected") throw authorized.reason;
      if (sourceRead.status === "rejected") throw sourceRead.reason;
      const sourceAuthorization = authorized.value;
      stages?.mark("authorize");
      if (record.session.lifecycle === "ended") {
        const removed = await getUnusedBrowserRemovalMessage(deps.db, {
          accountId: grant.accountId,
          workspaceId,
          browserSessionId,
        });
        if (removed) throw new BrowserSessionStateError(removed);
      }
      let sourceSession: Session | null = sourceRead.value;
      if (record.session.placement?.kind === "connected_machine") {
        if (sourceSession) {
          sourceSession = await browserRouteSession(
            deps,
            grant,
            record,
            sourceSession,
            authorizationOperation,
          );
        }
        if (sourceSession?.activeSandboxId !== record.session.placement.sandboxId) {
          throw sourcePlacementElsewhereApiError(
            "browser_session",
            record.session.placement.sandboxId,
          );
        }
      }
      stages?.mark("source_session");
      if (record.session.lifecycle !== "active" || !record.session.controller) {
        throw new BrowserSessionStateError("BrowserSession is not active");
      }
      const binding = record.session.controller;
      const admitted = await touchBrowserSessionController(deps.db, {
        accountId: grant.accountId,
        workspaceId,
        browserSessionId,
        controllerGeneration: binding.controllerGeneration,
        usedByPerson: usedByPerson(grant),
      });
      if (!admitted) {
        throw new BrowserSessionStateError("BrowserSession controller authority changed");
      }
      stages?.mark("control");
      const safelyReplayable =
        browserSessionStorageMode(record.session) !== "ephemeral_context" &&
        (channelOperation === "browser.read" || channelOperation === "browser.action");
      let controllerTransportFailed = false;
      const controllerRecoveryState = { attempted: false };
      const run = async (
        placement: BrowserPlacement,
        provisionedClient?: BrowserControlClient,
      ): Promise<T> => {
        authorizationReads.handOffToToolDispatch();
        // An active binding already proves browserd was provisioned. Reusing
        // it avoids restarting/checking the sidecar on every live input.
        const client = provisionedClient ?? connectController(deps, grant, record, placement);
        const tokens = deriveBrowserSessionControllerTokens({
          rootSecret: browserAuthorityRoot(deps),
          accountId: grant.accountId,
          workspaceId,
          placement: record.session.placement,
          placementInstanceId: placement.placementInstanceId,
          browserSessionId,
          controllerGeneration: binding.controllerGeneration,
          tokenGeneration: record.tokenGeneration,
        });
        const controller = {
          client,
          sessionClient: client.sessionClient({
            reference: {
              browserSessionId,
              controllerGeneration: binding.controllerGeneration,
            },
            ...tokens,
          }),
          record,
          binding,
          placement,
          sourceAuthorization,
        };
        let result: T;
        try {
          result = await callback(controller);
        } catch (error) {
          if (
            browserSessionStorageMode(record.session) === "ephemeral_context" &&
            (isMissingBrowserControllerSession(error) ||
              (error instanceof BrowserControlRequestError &&
                error.error.code === "controller_lost"))
          ) {
            const retired = await markEphemeralBrowserSessionLost(deps.db, {
              accountId: grant.accountId,
              workspaceId,
              browserSessionId,
              controllerGeneration: binding.controllerGeneration,
            });
            if (retired)
              await releaseInteractionHolder(
                deps,
                grant,
                workspaceId,
                browserSessionId,
                record.controllerHostSandboxGroupId,
              );
            throw new BrowserSessionStateError(
              "Ephemeral browser context was lost; create a new BrowserSession. No identity or operation was replayed.",
            );
          }
          if (!recoverMissing || !isMissingBrowserControllerSession(error)) throw error;
          await recoverActiveBrowserController(
            deps,
            grant,
            record,
            binding,
            placement,
            client,
            tokens,
            authorizationOperation,
          );
          result = await callback(controller);
        }
        return result;
      };
      const cached = await cachedBrowserPlacement(record);
      stages?.mark("placement_cache");
      if (cached) {
        try {
          return await run(cached);
        } catch (error) {
          if (!safelyReplayable || !isRetryableControllerTransport(error)) {
            throw error;
          }
          controllerTransportFailed = true;
          await recordLeaseControllerDataPlaneUrl(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            sandboxGroupId: cached.controllerHostSandboxGroupId!,
            expectedEpoch: cached.lease!.leaseEpoch,
            expectedInstanceId: cached.placementInstanceId,
            controllerDataPlaneUrl: null,
          }).catch(() => null);
        }
      }

      sourceSession ??= await requireSourceSession(deps, workspaceId, record.sourceSessionId);
      return await withBrowserPlacement(
        sourceSession,
        grant,
        record.session.placement,
        record.deviceWorkspaceId,
        binding.placementInstanceId,
        channelOperation,
        context.req.raw.signal,
        async (placement) => {
          stages?.mark("placement_resolve");
          const use = async () => {
            const cachedPlacement = await cacheBrowserControllerPlacement(
              grant,
              workspaceId,
              placement,
            ).catch(() => placement);
            stages?.mark("placement_cache_write");
            return await run(cachedPlacement);
          };
          if (browserSessionStorageMode(record.session) === "ephemeral_context") return await use();
          return await withControllerTransportRecovery({
            channelOperation,
            placementKind: placement.placement.kind,
            recoveryState: controllerRecoveryState,
            transportAlreadyFailed: controllerTransportFailed,
            use,
            admitRecovery: async () => {
              if (
                !(await touchBrowserSessionController(deps.db, {
                  accountId: grant.accountId,
                  workspaceId,
                  browserSessionId,
                  controllerGeneration: binding.controllerGeneration,
                  usedByPerson: usedByPerson(grant),
                }))
              ) {
                throw new BrowserSessionStateError("BrowserSession controller authority changed");
              }
            },
            recover: async () => {
              // Provision and restore through the original exec-capable session;
              // the cached tunnel alone cannot start browserd or its display.
              const client = await provisionController(
                deps,
                grant,
                record,
                placement,
                requestOrigin(context, deps.settings),
              );
              await cacheBrowserControllerPlacement(grant, workspaceId, placement).catch(
                () => placement,
              );
              return await run(placement, client);
            },
          });
        },
        browserSessionStorageMode(record.session) !== "ephemeral_context",
      );
    } catch (error) {
      throw browserRouteError(error, interactionControlRequestFor(channelOperation));
    }
  }

  return { withActiveBrowserController };
}

export type ActiveBrowserControllers = ReturnType<typeof createActiveBrowserControllers>;

type ActiveBrowserControllerCallback<T> = (input: {
  client: BrowserControlClient;
  sessionClient: ReturnType<BrowserControlClient["sessionClient"]>;
  record: BrowserSessionControlRecord;
  binding: NonNullable<BrowserSessionControlRecord["session"]["controller"]>;
  placement: BrowserPlacement;
  sourceAuthorization: ResolvedSessionAuthorization | null;
}) => Promise<T>;
