import { createHash } from "node:crypto";
import type { AccessGrant, BrowserSessionMutationResponse } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  completeBrowserSessionEnd,
  dispatchBrowserSessionOperation,
  failPreparedBrowserSessionEnd,
  prepareBrowserSessionEnd,
  sessionAttemptWasStopped,
} from "@opengeni/db";
import { type BrowserControlClient, BrowserControlRequestError } from "@opengeni/runtime/sandbox";
import { withInteractionHolderHeartbeat } from "../../interaction-holder-heartbeat";
import { interactionFailure, interactionHolderId, releaseInteractionHolder } from "./requests";

/**
 * End a browser that finished opening after its turn was stopped. A Stop ends
 * the turn at once, while the request that opens the browser runs on; from then
 * on the turn's own credential is refused, so only this request can still take
 * the browser back. Work that continues after a Pause, a Steer or a worker
 * handoff keeps its browser and finds it again as the chat's own.
 *
 * Returns the opened browser unchanged unless its turn was stopped. A failure
 * here leaves the browser open, as listed in the chat, where it can be ended.
 */
export async function endBrowserOpenedForStoppedTurn(
  deps: ApiRouteDeps,
  input: {
    grant: AccessGrant;
    workspaceId: string;
    /** The operation that opened the browser. */
    operationId: string;
    opened: BrowserSessionMutationResponse;
    controllerHostSandboxGroupId: string | null;
    connect: () => Promise<Pick<BrowserControlClient, "endSession">>;
  },
): Promise<BrowserSessionMutationResponse> {
  const { grant, workspaceId, opened } = input;
  const attemptId = grant.metadata?.attemptId;
  const controllerGeneration = opened.session.controller?.controllerGeneration;
  if (
    grant.principalKind !== "agent_attempt" ||
    typeof attemptId !== "string" ||
    opened.session.lifecycle !== "active" ||
    !controllerGeneration
  ) {
    return opened;
  }
  const browserSessionId = opened.session.id;
  const scope = { accountId: grant.accountId, workspaceId, browserSessionId };
  const operationId = stoppedOpeningEndOperationId(input.operationId);
  let prepared = false;
  try {
    if (!(await sessionAttemptWasStopped(deps.db, { ...scope, attemptId }))) return opened;
    await prepareBrowserSessionEnd(deps.db, {
      ...scope,
      operationId,
      actorSubjectId: grant.subjectId,
      expectedLifecycle: "active",
      expectedControllerGeneration: controllerGeneration,
    });
    prepared = true;
    const client = await input.connect();
    await dispatchBrowserSessionOperation(deps.db, { ...scope, operationId, controllerGeneration });
    await withInteractionHolderHeartbeat(
      deps,
      {
        grant,
        workspaceId,
        sandboxGroupId: input.controllerHostSandboxGroupId,
        holderId: interactionHolderId(browserSessionId),
        operationId,
        resourceId: browserSessionId,
        controllerGeneration,
      },
      async () => {
        try {
          await client.endSession(
            { browserSessionId, controllerGeneration },
            { removeState: true },
          );
        } catch (error) {
          // Already gone from the controller is what an end asks for.
          if (!(error instanceof BrowserControlRequestError && error.status === 404)) throw error;
        }
      },
    );
    const ended = await completeBrowserSessionEnd(deps.db, {
      ...scope,
      operationId,
      expectedControllerGeneration: controllerGeneration,
    });
    await releaseInteractionHolder(
      deps,
      grant,
      workspaceId,
      browserSessionId,
      input.controllerHostSandboxGroupId,
    ).catch(() => undefined);
    return { ...opened, session: ended.session };
  } catch (error) {
    const failure = interactionFailure(error);
    if (prepared) {
      // Only an end that never reached the controller returns to active.
      await failPreparedBrowserSessionEnd(deps.db, {
        ...scope,
        operationId,
        restoreLifecycle: "active",
        restoreFailureCode: null,
        expectedControllerGeneration: controllerGeneration,
        error: failure,
      }).catch(() => undefined);
    }
    console.warn("browser.stopped_opening_end_failed", { workspaceId, browserSessionId, failure });
    return opened;
  }
}

/** One end per opening, whichever request notices the Stop. */
function stoppedOpeningEndOperationId(operationId: string): string {
  const bytes = createHash("sha256")
    .update(`opengeni-browser-stopped-opening-end-v1\0${operationId}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
