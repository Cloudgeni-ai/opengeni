import type { RequestHumanInteractionToolInput } from "@opengeni/contracts";
import { OpenGeniApiError, type OpenGeniClient } from "@opengeni/sdk";
import {
  type CreateFirstPartyInteractionAttemptToolsInput,
  firstPartyInteractionClient,
} from "./first-party";

/** Where an interaction_request_human call that paused the turn stands. */
export type InteractionRequestTargetReading =
  | {
      controllerGeneration: string;
      targetGeneration: string;
      documentGeneration: string | null;
    }
  /** Why the target could not be read; the request is refused with it. */
  | string;

export type InteractionRequestTargetReader = (
  request: Extract<RequestHumanInteractionToolInput, { operation: "request" }>,
) => Promise<InteractionRequestTargetReading>;

/**
 * The request a pause must read its target for: every request that names no
 * auth run (an auth run supplies its own generations). The reading fills the
 * generations a request left out and checks the ones it supplied.
 */
export function interactionRequestNeedingCurrentTarget(
  input: RequestHumanInteractionToolInput,
): Extract<RequestHumanInteractionToolInput, { operation: "request" }> | null {
  if (input.operation !== "request" || input.authRunId) return null;
  return input;
}

const INTERACTION_REQUEST_TARGET_READ_TIMEOUT_MS = 15_000;

/**
 * Read the target a person-handoff request names, as it is now, so a request
 * that leaves its generations out records the target's current ones. Runs
 * with the attempt's own authority when the turn pauses; null when this
 * deployment has no first-party interaction access.
 */
export function createFirstPartyInteractionRequestTargetReader(
  input: CreateFirstPartyInteractionAttemptToolsInput,
): InteractionRequestTargetReader | null {
  const client = firstPartyInteractionClient(input);
  if (!client) return null;
  return async (request) =>
    await readInteractionRequestTarget(client, input.scope.workspaceId, request);
}

export async function readInteractionRequestTarget(
  transport: Pick<OpenGeniClient, "getBrowserTargetState" | "listComputerTargets">,
  workspaceId: string,
  request: Extract<RequestHumanInteractionToolInput, { operation: "request" }>,
): Promise<InteractionRequestTargetReading> {
  const browser = request.resourceKind === "browser_session";
  const options = { signal: AbortSignal.timeout(INTERACTION_REQUEST_TARGET_READ_TIMEOUT_MS) };
  try {
    if (browser) {
      const state = await transport.getBrowserTargetState(
        workspaceId,
        request.resourceId,
        request.targetId,
        options,
      );
      return {
        controllerGeneration: state.controllerGeneration,
        targetGeneration: state.targetGeneration,
        documentGeneration: state.documentGeneration,
      };
    }
    const listed = await transport.listComputerTargets(workspaceId, request.resourceId, options);
    const target = listed.targets.find((candidate) => candidate.id === request.targetId);
    if (!target) return `computer target ${request.targetId} was not found`;
    return {
      controllerGeneration: target.controllerGeneration,
      targetGeneration: target.targetGeneration,
      documentGeneration: null,
    };
  } catch (error) {
    const what = browser
      ? `browser tab ${request.targetId}`
      : `computer target ${request.targetId}`;
    if (error instanceof OpenGeniApiError && error.status === 404) {
      return `${what} was not found`;
    }
    if (error instanceof OpenGeniApiError && error.status === 409) {
      return `the ${browser ? "browser" : "computer"} session is not active or has changed`;
    }
    return `the current state of ${what} could not be read`;
  }
}
