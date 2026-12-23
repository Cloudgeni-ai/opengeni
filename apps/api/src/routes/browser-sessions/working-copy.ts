import {
  type AccessGrant,
  type BrowserWorkingCopyAdoption as BrowserWorkingCopyAdoptionValue,
  BrowserWorkingCopyAdoptionRequest,
  BrowserWorkingCopyAdoptionResponse,
  BrowserWorkingCopyInspection,
  type BrowserWorkingCopyRefusal as BrowserWorkingCopyRefusalValue,
  browserSessionStorageMode,
} from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  BrowserSessionStateError,
  getBrowserPrivateCheckpointAuthority,
  getBrowserSessionControlRecord,
  getExpiredBrowserSessionResume,
  recordAuditEvent,
} from "@opengeni/db";
import type {
  BrowserControlClient,
  PlacementBrowserWorkingCopyAdoption,
  PlacementBrowserWorkingCopyAuthority,
  PlacementBrowserWorkingCopyInspection,
} from "@opengeni/runtime/sandbox";
import type { Context, Hono } from "hono";
import { deriveBrowserSessionControllerTokens } from "../../browser-controller-authority";
import type { ActiveBrowserControllers } from "./active-controllers";
import { browserRouteError } from "./errors";
import type { BrowserPlacements } from "./placements";
import {
  authorizeSourceSession,
  browserAuthorityRoot,
  browserRouteSession,
  browserRuntimeTransport,
  parseEmptyJsonBody,
  parseJsonBody,
  provisionController,
  requestOrigin,
  requireSourceSession,
  requireUuidParam,
} from "./requests";

export function registerBrowserWorkingCopyRoutes(
  app: Hono,
  deps: ApiRouteDeps,
  placements: BrowserPlacements,
  controllers: ActiveBrowserControllers,
): void {
  const { withBrowserPlacement, browserRoutePreamble } = placements;
  const { withActiveBrowserController } = controllers;
  /** Run one working-copy request against the controller generation that owns
   * the browser's working copy, with the same session.control and placement
   * authority as any browser control: an active browser's own generation, or
   * for a lost browser the retained generation a resume would continue from.
   * The controller binds every request to the exact controller authority the
   * copy was launched under. Never replayed. */
  async function withPreservedWorkingCopy<T>(
    context: Context,
    callback: PreservedWorkingCopyCallback<T>,
  ): Promise<T> {
    const { workspaceId, grant, browserSessionId } = await browserRoutePreamble(
      context,
      "sessions:control",
    );
    const current = await getBrowserSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
    }).catch((error: unknown) => {
      throw browserRouteError(error);
    });
    if (current.session.lifecycle === "lost") {
      return await withLostBrowserWorkingCopy(
        context,
        grant,
        workspaceId,
        browserSessionId,
        callback,
      );
    }
    return await withActiveBrowserController(
      context,
      grant,
      workspaceId,
      browserSessionId,
      "session.control",
      "browser.control",
      async ({ client, record, binding, placement }) => {
        const transport = browserRuntimeTransport(record.session, placement.transport);
        if (
          transport.kind !== "managed" ||
          transport.engine !== "chromium" ||
          transport.ephemeralPartition ||
          browserSessionStorageMode(record.session) !== "private_profile"
        ) {
          throw new BrowserSessionStateError(WORKING_COPY_REFUSAL_EXPLANATIONS.unsupported_browser);
        }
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
        return await callback({
          grant,
          workspaceId,
          browserSessionId,
          client,
          authority: {
            browserSessionId,
            controllerGeneration: binding.controllerGeneration,
            tokenGeneration: record.tokenGeneration,
            ...tokens,
          },
        });
      },
      // A missing controller session is the state being inspected; never
      // launch anything to "recover" it here.
      false,
    );
  }

  /** A lost browser has no active controller binding, but the controller
   * generation of its last launch still owns its working copy, exactly as
   * resume uses it. Inspecting, adopting or reverting that copy goes to the
   * same generation; nothing is launched here. */
  async function withLostBrowserWorkingCopy<T>(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    browserSessionId: string,
    callback: PreservedWorkingCopyCallback<T>,
  ): Promise<T> {
    try {
      return await reachLostBrowserWorkingCopy(
        context,
        grant,
        workspaceId,
        browserSessionId,
        callback,
      );
    } catch (error) {
      throw browserRouteError(error);
    }
  }

  async function reachLostBrowserWorkingCopy<T>(
    context: Context,
    grant: AccessGrant,
    workspaceId: string,
    browserSessionId: string,
    callback: PreservedWorkingCopyCallback<T>,
  ): Promise<T> {
    const record = await getBrowserSessionControlRecord(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
    });
    await authorizeSourceSession(deps, grant, record.sourceSessionId, "session.control");
    const expired = await getExpiredBrowserSessionResume(deps.db, {
      accountId: grant.accountId,
      workspaceId,
      browserSessionId,
    });
    if (!expired?.controllerGeneration) {
      throw new BrowserSessionStateError(
        "This browser was lost without a working copy that its controller still keeps, so there is nothing to inspect or adopt. Resume it to restore its last saved state.",
      );
    }
    const retained = record.session.controller;
    if (
      retained ? retained.controllerGeneration !== expired.controllerGeneration : expired.settleable
    ) {
      throw new BrowserSessionStateError("BrowserSession controller authority changed", {
        rejectionReason: "controller_stale",
      });
    }
    const sourceSession = await browserRouteSession(
      deps,
      grant,
      record,
      await requireSourceSession(deps, workspaceId, record.sourceSessionId),
      "session.control",
    );
    if (
      record.session.placement.kind === "connected_machine" &&
      sourceSession.activeSandboxId !== record.session.placement.sandboxId
    ) {
      throw new BrowserSessionStateError(
        "The chat that created this browser is no longer attached to the machine the browser ran on, so its working copy cannot be reached. Attach the chat to that machine again first.",
      );
    }
    return await withBrowserPlacement(
      sourceSession,
      grant,
      record.session.placement,
      record.deviceWorkspaceId,
      retained?.placementInstanceId ?? null,
      "browser.control",
      context.req.raw.signal,
      async (placement) => {
        const transport = browserRuntimeTransport(record.session, placement.transport);
        if (
          transport.kind !== "managed" ||
          transport.engine !== "chromium" ||
          transport.ephemeralPartition ||
          browserSessionStorageMode(record.session) !== "private_profile"
        ) {
          throw new BrowserSessionStateError(WORKING_COPY_REFUSAL_EXPLANATIONS.unsupported_browser);
        }
        const client = await provisionController(
          deps,
          grant,
          record,
          placement,
          requestOrigin(context, deps.settings),
        );
        const tokens = deriveBrowserSessionControllerTokens({
          rootSecret: browserAuthorityRoot(deps),
          accountId: grant.accountId,
          workspaceId,
          placement: record.session.placement,
          placementInstanceId: placement.placementInstanceId,
          browserSessionId,
          controllerGeneration: expired.controllerGeneration!,
          tokenGeneration: record.tokenGeneration,
        });
        return await callback({
          grant,
          workspaceId,
          browserSessionId,
          client,
          authority: {
            browserSessionId,
            controllerGeneration: expired.controllerGeneration!,
            tokenGeneration: record.tokenGeneration,
            ...tokens,
          },
        });
      },
      false,
    );
  }

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/working-copy/inspection",
    async (context) => {
      await parseEmptyJsonBody(context);
      const result = await withPreservedWorkingCopy(
        context,
        async ({ grant, workspaceId, browserSessionId, client, authority }) => {
          const inspection = await client.inspectWorkingCopy(authority);
          const checkpoint = await getBrowserPrivateCheckpointAuthority(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            browserSessionId,
          }).catch(() => null);
          return BrowserWorkingCopyInspection.parse({
            browserSessionId,
            controllerGeneration: authority.controllerGeneration,
            adoptable: inspection.refusal === null && inspection.manifest !== null,
            refusal: inspection.refusal,
            explanation: workingCopyInspectionExplanation(
              inspection,
              checkpoint?.createdAt ?? null,
            ),
            manifest: inspection.manifest,
            platformSupported: inspection.platformSupported,
            profileIdentityMatches: inspection.profileIdentityMatches,
            profileInUse: inspection.profileInUse,
            receipt: inspection.receipt,
            freshness: { status: "unknown", latestCheckpointAt: checkpoint?.createdAt ?? null },
            activeAdoption: inspection.activeAdoption,
          });
        },
      );
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/working-copy/adoptions",
    async (context) => {
      const request = await parseJsonBody(context, BrowserWorkingCopyAdoptionRequest);
      const result = await withPreservedWorkingCopy(
        context,
        async ({ grant, workspaceId, browserSessionId, client, authority }) => {
          // Durable attribution before any effect: who selected which exact
          // bytes as this browser's state. Freshness stays unproven.
          await recordAuditEvent(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            action: "browserSession.working_copy.adoption_requested",
            targetType: "browser_session",
            targetId: browserSessionId,
            metadata: {
              operationId: request.operationId,
              manifestDigest: request.manifestDigest,
              controllerGeneration: authority.controllerGeneration,
            },
          });
          const adoption = await client.adoptWorkingCopy({
            ...authority,
            operationId: request.operationId,
            manifestDigest: request.manifestDigest,
          });
          await recordAuditEvent(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            action: "browserSession.working_copy.adoption_settled",
            targetType: "browser_session",
            targetId: browserSessionId,
            metadata: {
              operationId: adoption.operationId,
              manifestDigest: adoption.manifestDigest,
              controllerGeneration: adoption.controllerGeneration,
              phase: adoption.phase,
              failureCode: adoption.failureCode,
            },
          }).catch(() => undefined);
          return BrowserWorkingCopyAdoptionResponse.parse({
            inFlight: false,
            adoption: publicWorkingCopyAdoption(adoption),
            explanation: workingCopyAdoptionExplanation(false, adoption),
          });
        },
      );
      return context.json(result);
    },
  );

  app.get(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/working-copy/adoptions/:operationId",
    async (context) => {
      const operationId = requireUuidParam(context, "operationId");
      const result = await withPreservedWorkingCopy(context, async ({ client, authority }) => {
        const status = await client.workingCopyAdoption(authority, operationId);
        return BrowserWorkingCopyAdoptionResponse.parse({
          inFlight: status.inFlight,
          adoption: status.adoption ? publicWorkingCopyAdoption(status.adoption) : null,
          explanation: workingCopyAdoptionExplanation(status.inFlight, status.adoption),
        });
      });
      return context.json(result);
    },
  );

  app.post(
    "/v1/workspaces/:workspaceId/browser-sessions/:browserSessionId/working-copy/adoptions/:operationId/revert",
    async (context) => {
      const operationId = requireUuidParam(context, "operationId");
      const result = await withPreservedWorkingCopy(
        context,
        async ({ grant, workspaceId, browserSessionId, client, authority }) => {
          await recordAuditEvent(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            action: "browserSession.working_copy.revert_requested",
            targetType: "browser_session",
            targetId: browserSessionId,
            metadata: { operationId, controllerGeneration: authority.controllerGeneration },
          });
          const status = await client.revertWorkingCopyAdoption({ ...authority, operationId });
          await recordAuditEvent(deps.db, {
            accountId: grant.accountId,
            workspaceId,
            subjectId: grant.subjectId,
            action: "browserSession.working_copy.revert_settled",
            targetType: "browser_session",
            targetId: browserSessionId,
            metadata: {
              operationId,
              controllerGeneration: authority.controllerGeneration,
              phase: status.adoption?.phase ?? null,
              failureCode: status.adoption?.failureCode ?? null,
            },
          }).catch(() => undefined);
          return BrowserWorkingCopyAdoptionResponse.parse({
            inFlight: status.inFlight,
            adoption: status.adoption ? publicWorkingCopyAdoption(status.adoption) : null,
            explanation: workingCopyAdoptionExplanation(status.inFlight, status.adoption),
          });
        },
      );
      return context.json(result);
    },
  );
}

const WORKING_COPY_REFUSAL_EXPLANATIONS: Record<BrowserWorkingCopyRefusalValue, string> = {
  unsupported_platform:
    "Adopting a working copy is supported only for browsers on Linux machines, where the controller can prove no process uses the copy. Nothing was changed.",
  unsupported_browser:
    "Only a managed Chromium browser with a private profile keeps a working copy that can be adopted. Nothing was changed.",
  browser_running:
    "The browser is running, starting or being ended on its controller, so there is no stopped working copy to adopt now. If it is running, use it normally; otherwise inspect again once it has stopped.",
  working_copy_invalid:
    "The browser's working directory on its machine is missing, incomplete or not a plain directory, so it cannot be adopted. Nothing was changed.",
  receipt_not_adoptable:
    "The working copy has no completed record of a browser launch, so it cannot be adopted. Its record and recovery state are preserved.",
  authority_changed:
    "The working copy was launched under a different controller authority than this browser now has, so it cannot be adopted for it. Nothing was changed.",
  process_state_unknown:
    "It cannot be proven that no process uses the copy's browser profile. Close any browser using it, then inspect again. Nothing was changed.",
  adoption_not_needed:
    "The working copy is the same directory the browser was launched in, so it needs no adoption; the browser continues from it when it is next used.",
  adoption_unresolved:
    "An earlier adoption for this browser has not finished. Check it with getBrowserSessionWorkingCopyAdoption and its operation id (see activeAdoption). Inspecting and checking never change it; retrying that same adoption with the same operationId and manifestDigest settles it. Do not start another.",
};

function workingCopyInspectionExplanation(
  inspection: PlacementBrowserWorkingCopyInspection,
  latestCheckpointAt: string | null,
): string {
  if (inspection.refusal) return WORKING_COPY_REFUSAL_EXPLANATIONS[inspection.refusal];
  const manifest = inspection.manifest!;
  return [
    `This working copy can be adopted: ${manifest.entries} entries, ${manifest.bytes} bytes, manifest digest ${manifest.digest}.`,
    manifest.excluded.length > 0
      ? `Left out because the controller rebuilds them: ${manifest.excluded.join(", ")}. Everything else is in the digest.`
      : "Every entry is in the digest.",
    "It is not the directory the browser was launched in (it was moved, copied or restored), so the browser refuses to continue from it until it is adopted.",
    latestCheckpointAt
      ? `How recent its contents are is not proven; the browser's latest saved checkpoint is from ${latestCheckpointAt}.`
      : "How recent its contents are is not proven.",
    "Adopting selects exactly these bytes as the browser's state and is never replaced by an older checkpoint afterwards; the directory it replaces is kept.",
    "To adopt, call adoptBrowserSessionWorkingCopy with this manifestDigest and a new operationId. If the bytes change first, the adoption is refused.",
  ].join(" ");
}

function publicWorkingCopyAdoption(
  adoption: PlacementBrowserWorkingCopyAdoption,
): BrowserWorkingCopyAdoptionValue {
  return {
    operationId: adoption.operationId,
    browserSessionId: adoption.browserSessionId,
    controllerGeneration: adoption.controllerGeneration,
    manifestDigest: adoption.manifestDigest,
    phase: adoption.phase,
    failureCode: adoption.failureCode,
    retainedDirectories: adoption.retainedDirectories,
    createdAt: adoption.createdAt,
    updatedAt: adoption.updatedAt,
  };
}

function workingCopyAdoptionExplanation(
  inFlight: boolean,
  adoption: PlacementBrowserWorkingCopyAdoption | null,
): string {
  const kept = adoption?.retainedDirectories.length
    ? ` Kept on the machine for separate cleanup: ${adoption.retainedDirectories.join(", ")}.`
    : "";
  if (inFlight)
    return "The adoption is still running on the controller. Check again with getBrowserSessionWorkingCopyAdoption; do not start another.";
  if (!adoption)
    return "The controller has no record of this adoption, which proves it changed nothing there.";
  switch (adoption.phase) {
    case "adopted":
      return `Adopted. The browser continues from the copy with manifest digest ${adoption.manifestDigest} the next time it is used, and is never replaced by an older checkpoint.${kept}`;
    case "interrupted":
    case "failed":
      return `The adoption stopped before the copy took the browser's place${adoption.failureCode ? ` (${adoption.failureCode})` : ""}; the browser's own directory is unchanged.${kept}`;
    case "collision":
      return `The adoption found the browser's directories in an unexpected state (${adoption.failureCode ?? "unknown"}) and stopped without moving or removing anything more. The browser stays unavailable until this adoption is reverted with revertBrowserSessionWorkingCopyAdoption, which puts the browser's own directory back and keeps the staged copy. If the revert refuses, the directories need a person on that machine.${kept}`;
    case "reverting":
      return "A revert of this adoption stopped part way and is not running. Retry revertBrowserSessionWorkingCopyAdoption with the same operationId to finish it; a retry repeats nothing already done.";
    case "reverted":
      return `Reverted. The browser's own directory is back in place and the staged copy was not used.${kept}`;
    default:
      return "The adoption stopped part way and is not running. Checking it never changes it. To finish it, retry the same adoption with the same operationId and manifestDigest under the authority that approved it; a retry repeats nothing already done. To undo it instead, revert it with revertBrowserSessionWorkingCopyAdoption. Do not start another.";
  }
}

type PreservedWorkingCopyCallback<T> = (input: {
  grant: AccessGrant;
  workspaceId: string;
  browserSessionId: string;
  client: BrowserControlClient;
  authority: PlacementBrowserWorkingCopyAuthority;
}) => Promise<T>;
