import type { AttemptToolExecutionContext } from "@opengeni/codemode";
import {
  type BrowserSession,
  type BrowserTarget,
  BrowserTargetListResponse,
  type InteractionPlacement,
  browserSessionStorageMode,
} from "@opengeni/contracts";
import { type InteractionTransport, OpenGeniApiError } from "@opengeni/sdk";
import type { z } from "zod";
import {
  type AttachedProfileChoice,
  agentAttachedProfile,
  chooseAttachedProfile,
} from "./attached-profiles";
import {
  adoptBrowserWorkingCopy,
  isReconnectedAttachedBrowser,
  isResumablePausedBrowser,
  uncontinuableBrowserReason,
  workingCopyRecoveryError,
} from "./browser-resume";
import { derivedOperationId } from "./computer-batches";
import { isRemovedUnusedBrowserError } from "./gone-targets";
import { agentBrowserTarget, projectBrowserObservation } from "./page-view";
import {
  type ChatMoveRecord,
  type InteractionPlacementTransport,
  type ReattachedBrowserRecord,
  type ReplacedBrowserRecord,
  compatibleInteractionPlacement,
  moveChatToRequestedMachine,
  newestRelevant,
  readCurrentInteractionPlacement,
} from "./placement";
import type { CompactBrowserObservation } from "./schemas/browser-pages";
import type { BrowserOpenInput, BrowserOpenOutput } from "./schemas/browser-sessions";

export async function openBrowser(
  transport: InteractionPlacementTransport,
  workspaceId: string,
  sourceSessionId: string,
  value: z.output<typeof BrowserOpenInput>,
  context: AttemptToolExecutionContext,
  extensionUrl: string,
  chatMove: ChatMoveRecord = { moved: false },
  reattached: ReattachedBrowserRecord = { from: null },
  replaced: ReplacedBrowserRecord = { from: null, reason: null },
): Promise<z.input<typeof BrowserOpenOutput>> {
  let session: z.infer<typeof BrowserSession>;
  let created = false;
  // Whether the open picked this browser itself (the default reuse) rather
  // than being given it: only such a browser is replaced when it turns out it
  // can never be continued.
  let reusedByDefault = false;
  // A create that launched the browser in this call returns its tabs and the
  // opened tab's observation, which replaces the two reads below.
  let initialView: Awaited<ReturnType<InteractionTransport["createBrowserSession"]>>["initialView"];
  let profileChoice: AttachedProfileChoice | undefined;
  // Continue in the same Chrome profile as a session there that ended when
  // that Chrome reconnected: reuse this chat's live session there, or open
  // one, exactly as an open of that profile would.
  const continueReconnected = async (
    ended: z.infer<typeof BrowserSession> & {
      placement: { kind: "attached_device"; deviceId: string };
    },
  ) => {
    reattached.from = ended.id;
    const { browserSessionId: _ended, ...rest } = value;
    return await openBrowser(
      transport,
      workspaceId,
      sourceSessionId,
      { ...rest, placement: { kind: "attached_device", deviceId: ended.placement.deviceId } },
      context,
      extensionUrl,
      chatMove,
    );
  };
  if (value.browserSessionId) {
    session = await transport.getBrowserSession(workspaceId, value.browserSessionId);
    if (isReconnectedAttachedBrowser(session)) return await continueReconnected(session);
    if (value.storageMode && browserSessionStorageMode(session) !== value.storageMode)
      throw new Error("existing BrowserSession storage mode does not match request");
  } else {
    // placement={kind:'attached_device'} without a deviceId means "the person's
    // own Chrome". Read the profile inventory alongside the reuse lookup so the
    // resolution adds no sequential round trip. The chat's current machine is
    // read too: a profile on the computer this session runs on comes first.
    const resolveProfile =
      value.placement?.kind === "attached_device" && !("deviceId" in value.placement);
    const moved =
      value.placement?.kind === "connected_machine"
        ? await moveChatToRequestedMachine(
            transport,
            workspaceId,
            sourceSessionId,
            value.placement,
            chatMove,
          )
        : null;
    const [listed, attachedInventory, currentPlacement] = await Promise.all([
      value.mode === "new"
        ? { sessions: [] }
        : transport.listBrowserSessions(workspaceId, {
            associatedSessionId: sourceSessionId,
            includeTerminal: false,
          }),
      resolveProfile
        ? transport.listAttachedBrowsers(workspaceId, { includeDisconnected: false })
        : null,
      moved
        ? moved
        : resolveProfile || (value.mode !== "new" && value.placement?.kind === "connected_machine")
          ? // Only a preference here: a failed read must not fail the open.
            readCurrentInteractionPlacement(transport, workspaceId, sourceSessionId).catch(
              () => null,
            )
          : value.mode === "new" || value.placement
            ? null
            : readCurrentInteractionPlacement(transport, workspaceId, sourceSessionId),
    ]);
    // The agent-facing browser is human-capable by default. A headless session
    // is a deliberately narrower execution mode and must never be silently
    // reused for an omitted/default headed request: OAuth providers such as
    // Google reject that automation-shaped login surface.
    const requestedHeadless = value.headless ?? false;
    // Without a deviceId, a session on a profile that has since disconnected
    // is not reusable: its calls would all fail while another profile is
    // connected. The open then chooses among the connected profiles.
    const connectedProfileIds = attachedInventory
      ? new Set(
          attachedInventory.devices
            .filter(
              (device) => device.state === "connected" && device.capabilities.debuggerAttachment,
            )
            .map((device) => device.id),
        )
      : null;
    const reusable =
      value.mode === "new"
        ? null
        : newestRelevant(
            listed.sessions.filter(
              (candidate) =>
                candidate.headless === requestedHeadless &&
                browserSessionStorageMode(candidate) === (value.storageMode ?? "private_profile") &&
                compatibleInteractionPlacement(
                  candidate.placement,
                  value.placement,
                  currentPlacement,
                ) &&
                (connectedProfileIds === null ||
                  (candidate.placement.kind === "attached_device" &&
                    connectedProfileIds.has(candidate.placement.deviceId))) &&
                (value.identityId === undefined || candidate.identityId === value.identityId) &&
                (value.baseRevisionId === undefined ||
                  candidate.baseRevisionId === value.baseRevisionId) &&
                (value.networkRouteId === undefined ||
                  candidate.networkRouteId === value.networkRouteId) &&
                (value.linkedComputerSessionId === undefined ||
                  candidate.linkedComputerSessionId === value.linkedComputerSessionId),
            ),
            sourceSessionId,
          );
    if (reusable) {
      session = reusable;
      reusedByDefault = true;
    } else {
      created = true;
      if (attachedInventory) {
        profileChoice = chooseAttachedProfile(
          attachedInventory,
          currentPlacement?.kind === "connected_machine" ? currentPlacement.sandboxId : null,
          extensionUrl,
        );
      }
      // Without a deviceId, chooseAttachedProfile has resolved one (or thrown).
      const placement = profileChoice
        ? { kind: "attached_device" as const, deviceId: profileChoice.chosen.id }
        : (value.placement as z.infer<typeof InteractionPlacement> | undefined);
      const createdResponse = await transport.createBrowserSession(workspaceId, {
        operationId: context.operationId,
        sessionId: sourceSessionId,
        ...(value.name ? { name: value.name } : {}),
        ...(value.initialUrl ? { initialUrl: value.initialUrl } : {}),
        headless: requestedHeadless,
        ...(value.storageMode ? { storageMode: value.storageMode } : {}),
        ...(placement ? { placement } : {}),
        ...(value.identityId ? { identityId: value.identityId } : {}),
        ...(value.baseRevisionId ? { baseRevisionId: value.baseRevisionId } : {}),
        ...(value.networkRouteId ? { networkRouteId: value.networkRouteId } : {}),
        ...(value.linkedComputerSessionId
          ? { linkedComputerSessionId: value.linkedComputerSessionId }
          : {}),
      });
      session = createdResponse.session;
      initialView = createdResponse.initialView;
      // A browser that failed to start is not a result to act on: report why,
      // so the caller fixes the cause instead of retrying an opaque failure.
      const launchError = createdResponse.operation?.error;
      if (launchError && session.lifecycle === "failed") {
        throw new OpenGeniApiError(
          launchError.code === "unsupported" ? 422 : 502,
          `BrowserSession ${session.id} did not start: ${launchError.message}`,
          { code: launchError.code, retryable: launchError.retryable },
        );
      }
    }
  }
  if (value.adoptWorkingCopy) {
    if (!isResumablePausedBrowser(session))
      throw new OpenGeniApiError(
        409,
        `BrowserSession ${session.id} is ${session.lifecycle}, so it has no stopped working copy to adopt; call browser_open without adoptWorkingCopy.`,
        { code: "conflict", retryable: false },
      );
    await adoptBrowserWorkingCopy(transport, workspaceId, session.id, value.adoptWorkingCopy);
  }
  // The browser this open chose for itself cannot be continued, ever: open a
  // new one instead of failing every default open on it. It is kept, and an
  // open that names it still says why it cannot continue.
  const replaceUncontinuable = async (error: unknown) => {
    const reason = reusedByDefault
      ? await uncontinuableBrowserReason(transport, workspaceId, session.id, error)
      : null;
    if (reason === null) return null;
    replaced.from = session.id;
    replaced.reason = reason;
    // Its own operation: this call's ID may already name the failed resume,
    // and a retry of this call opens the same replacement.
    return await openBrowser(
      transport,
      workspaceId,
      sourceSessionId,
      { ...value, mode: "new" },
      {
        ...context,
        operationId: derivedOperationId("browser-replacement", context.operationId, session.id),
      },
      extensionUrl,
      chatMove,
      reattached,
    );
  };
  if (isResumablePausedBrowser(session)) {
    const stoppedId = session.id;
    let resumed: Awaited<ReturnType<InteractionTransport["resumeBrowserSession"]>>;
    try {
      resumed = await transport.resumeBrowserSession(workspaceId, stoppedId, {
        operationId: context.operationId,
      });
    } catch (error) {
      const replacement = await replaceUncontinuable(error);
      if (replacement) return replacement;
      throw (await workingCopyRecoveryError(transport, workspaceId, stoppedId)) ?? error;
    }
    if (resumed.operation?.state === "failed") {
      const recovery = await workingCopyRecoveryError(transport, workspaceId, stoppedId);
      if (recovery) throw recovery;
    }
    session = resumed.session;
  }
  const chosenProfile = profileChoice
    ? {
        attachedProfile: agentAttachedProfile(profileChoice.chosen, profileChoice.machines),
        ...(profileChoice.others.length > 0
          ? {
              otherAttachedProfiles: profileChoice.others.map((device) =>
                agentAttachedProfile(device, profileChoice!.machines),
              ),
            }
          : {}),
      }
    : {};
  if (session.lifecycle !== "active") {
    if (session.lifecycle === "ended" && value.browserSessionId) {
      // Only the server knows that this browser was removed for having gone
      // unused; any other ended browser reads as before.
      await transport.listBrowserTargets(workspaceId, session.id).catch((error: unknown) => {
        if (isRemovedUnusedBrowserError(error)) throw error;
      });
    }
    return { session, targets: [], ...chosenProfile };
  }
  let targets: z.infer<typeof BrowserTargetListResponse>["targets"];
  try {
    targets =
      initialView?.targets ?? (await transport.listBrowserTargets(workspaceId, session.id)).targets;
  } catch (error) {
    // A session in the person's Chrome can still read as active after that
    // Chrome reconnected: the server ends it only when it is next used, and
    // this read is that use. Read it again, and continue in the same profile
    // as for a session that had already ended.
    if (
      session.placement.kind === "attached_device" &&
      error instanceof OpenGeniApiError &&
      error.status === 409
    ) {
      const now = await transport.getBrowserSession(workspaceId, session.id).catch(() => null);
      if (now && isReconnectedAttachedBrowser(now)) return await continueReconnected(now);
    }
    const replacement = await replaceUncontinuable(error);
    if (replacement) return replacement;
    throw error;
  }
  if (
    value.initialUrl &&
    !created &&
    !targets.some((target) => sameBrowserUrl(target.url, value.initialUrl!))
  ) {
    if (!transport.openBrowserTargetWithInventory) {
      throw new Error("browser transport does not support metadata-only tab opening");
    }
    const inventory = BrowserTargetListResponse.parse(
      await transport.openBrowserTargetWithInventory(workspaceId, session.id, {
        url: value.initialUrl,
      }),
    );
    const controllerGeneration = session.controller?.controllerGeneration;
    if (
      inventory.browserSessionId !== session.id ||
      inventory.controllerGeneration !== controllerGeneration ||
      inventory.targets.some(
        (target) =>
          target.browserSessionId !== session.id ||
          target.controllerGeneration !== controllerGeneration,
      )
    ) {
      throw new Error("browser transport returned inventory for another session binding");
    }
    targets = inventory.targets;
  }
  const primary = openedBrowserTarget(
    targets,
    value.initialUrl,
    initialView?.observation.target.id,
  );
  const observation = !primary
    ? undefined
    : initialView?.observation.target.id === primary.id
      ? projectBrowserObservation(initialView.observation, "compact")
      : await observeOpenedBrowserTarget(transport, workspaceId, session.id, primary);
  // A browser opened on a URL is about that tab. A person's own Chrome profile
  // can hold dozens of unrelated tabs; listing them all costs context on every
  // later step, so only the opened tab is returned with a count of the rest
  // (browser_tabs list shows them).
  const opened =
    value.initialUrl && primary && sameBrowserUrl(primary.url, value.initialUrl)
      ? primary
      : undefined;
  const shown = opened && targets.length > 1 ? [opened] : targets;
  return {
    session,
    targets: shown.map(agentBrowserTarget),
    ...(shown.length < targets.length ? { otherTabCount: targets.length - shown.length } : {}),
    ...(observation ? { observation } : {}),
    ...chosenProfile,
    ...(initialView?.notice ? { notice: initialView.notice } : {}),
  };
}

/**
 * The tab the agent most likely acts on next: the tab this open launched, else
 * the session's own (selected) tab showing the requested URL, else any tab
 * showing it, else the selected page. An attached Chrome profile lists the
 * person's tabs and other sessions' tabs too, so an older tab on the same URL
 * must not win over the one this session opened.
 */
function openedBrowserTarget(
  targets: z.infer<typeof BrowserTarget>[],
  initialUrl: string | undefined,
  launchedTargetId: string | undefined,
): z.infer<typeof BrowserTarget> | undefined {
  const pages = targets.filter((target) => target.kind === "page");
  const launched = launchedTargetId
    ? pages.find((target) => target.id === launchedTargetId)
    : undefined;
  if (launched) return launched;
  const showingUrl = initialUrl
    ? pages.filter((target) => sameBrowserUrl(target.url, initialUrl))
    : [];
  return (
    showingUrl.find((target) => target.selected) ??
    showingUrl[0] ??
    pages.find((target) => target.selected) ??
    (pages.length === 1 ? pages[0] : undefined)
  );
}

/**
 * A compact observation of the opened tab. Opening a browser is almost always
 * followed by reading it, so this saves that model round trip. It is a
 * read-only convenience: if it fails, the open still succeeds and the agent can
 * observe explicitly.
 */
async function observeOpenedBrowserTarget(
  transport: InteractionTransport,
  workspaceId: string,
  browserSessionId: string,
  primary: z.infer<typeof BrowserTarget>,
): Promise<z.infer<typeof CompactBrowserObservation> | undefined> {
  try {
    return projectBrowserObservation(
      await transport.observeBrowserTarget(workspaceId, browserSessionId, primary.id),
      "compact",
    );
  } catch {
    return undefined;
  }
}

function sameBrowserUrl(left: string, right: string): boolean {
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return left === right;
  }
}
