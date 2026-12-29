/** Server only. These SDKs already have closed wire contracts; never relay arbitrary JSON. */
import {
  BrowserSession,
  BrowserSessionListResponse,
  BrowserTargetListResponse,
  BrowserClipboard,
  BrowserObservation,
  BrowserSessionAttachment,
  BrowserSessionHeartbeatResponse,
  BrowserActionReceipt,
  InteractionInterventionListResponse,
  InteractionInterventionMutationResponse,
  InteractionIntervention,
} from "@opengeni/contracts";
import { ConnectProvider, ConnectAccount, ConnectAttempt } from "@opengeni/contracts/connect";
import type { ChatFeature, TextChoiceRoute } from "./text-choice-routes";
import type { SessionProxyContext } from "./session-proxy";
import { prepareAppTool } from "./text-choice-app-tools";
import { projectApp } from "./text-choice-apps";
import { readResponse } from "./text-choice-response";

/** Opt into individual companion APIs on the product server. Loading their
 * validators here keeps them out of the general SDK and browser graphs. */
export function textChoiceFeatures(...enabled: ChatFeature[]) {
  return { enabled, browserInterventionOrigin, projectChatCompanion, prepareAppTool, projectApp };
}

async function browserInterventionOrigin(
  { client, workspaceId, request }: SessionProxyContext,
  id: string,
) {
  const pending = readResponse(
    InteractionIntervention,
    await client.requestJson(
      "GET",
      `/v1/workspaces/${encodeURIComponent(workspaceId)}/interaction-interventions/${encodeURIComponent(id)}`,
      undefined,
      {},
      { signal: request.signal },
    ),
  );
  return pending.id === id &&
    pending.workspaceId === workspaceId &&
    pending.resourceKind === "browser_session"
    ? pending.originatingSessionId
    : null;
}

function attempt(value: unknown, workspaceId: string) {
  const result = readResponse(ConnectAttempt, value);
  if (result.workspaceId !== workspaceId) throw new Error("Unexpected workspace");
  if (result.error) result.error = { ...result.error, message: "Could not connect this account." };
  return result;
}

async function projectChatCompanion(
  route: TextChoiceRoute,
  value: unknown,
  context: SessionProxyContext,
  authorize: (id: string) => Promise<boolean>,
): Promise<unknown> {
  const { workspaceId } = context;
  const id = context.route?.segments[1];
  const decisions = new Map<string, Promise<boolean>>();
  function visible(chat: string) {
    const decision = decisions.get(chat) ?? authorize(chat);
    decisions.set(chat, decision);
    return decision;
  }
  function bound<T extends { browserSessionId: string }>(result: T) {
    if (result.browserSessionId !== id) throw new Error("Unexpected browser");
    return result;
  }
  function observation(result: BrowserObservation) {
    bound(result.target);
    // The viewer uses the frame, not the controller's arbitrary native tree.
    return { ...bound(result), semantic: null };
  }
  const browser = async (session: BrowserSession) => {
    if (session.workspaceId !== workspaceId || (route === "browser" && session.id !== id))
      throw new Error("Unexpected browser");
    const { accountId: _account, createdBySubjectId: _creator, associations, ...view } = session;
    const shown = [];
    for (const { sessionId, relationship, lastUsedAt } of associations) {
      if (await visible(sessionId)) shown.push({ sessionId, relationship, lastUsedAt });
    }
    return { ...view, associations: shown };
  };
  const intervention = async (request: InteractionIntervention) => {
    if (
      request.resourceKind !== "browser_session" ||
      request.workspaceId !== workspaceId ||
      !(await visible(request.originatingSessionId))
    )
      return null;
    const {
      accountId: _account,
      originatingAttemptId: _attempt,
      originatingToolOperationId: _tool,
      responseActorSubjectId: _actor,
      ...view
    } = request;
    return view;
  };
  switch (route) {
    case "connect-catalog":
      return readResponse(ConnectProvider.array(), value);
    case "connect-accounts":
      return readResponse(ConnectAccount.array(), value);
    case "connect-pending": {
      if (!Array.isArray(value)) throw new Error("Expected attempts");
      return value.map((v) => attempt(v, workspaceId));
    }
    case "connect-attempt": {
      const result = attempt(value, workspaceId);
      const requested = context.route?.segments[2];
      if (requested && requested !== result.id) throw new Error("Unexpected attempt");
      return result;
    }
    case "disconnect":
      return {};
    case "browsers": {
      const { revision, sessions } = readResponse(BrowserSessionListResponse, value);
      return { revision, sessions: await Promise.all(sessions.map(browser)) };
    }
    case "browser":
      return browser(readResponse(BrowserSession, value));
    case "browser-clipboard":
      return bound(readResponse(BrowserClipboard, value));
    case "browser-targets": {
      const inventory = bound(readResponse(BrowserTargetListResponse, value));
      inventory.targets.forEach(bound);
      return inventory;
    }
    case "browser-observation":
      return observation(readResponse(BrowserObservation, value));
    case "browser-attach":
      return bound(readResponse(BrowserSessionAttachment, value));
    case "browser-heartbeat":
      return bound(readResponse(BrowserSessionHeartbeatResponse, value));
    case "browser-act": {
      const result = bound(readResponse(BrowserActionReceipt, value));
      if (result.observation) result.observation = observation(result.observation);
      if (result.error)
        result.error = {
          code: result.error.code,
          retryable: result.error.retryable,
          message: "The browser could not complete this action.",
        };
      return result;
    }
    case "interventions": {
      const { interventions } = readResponse(InteractionInterventionListResponse, value);
      return {
        interventions: (await Promise.all(interventions.map(intervention))).filter(Boolean),
      };
    }
    case "intervention-resolve": {
      const result = readResponse(InteractionInterventionMutationResponse, value);
      if (
        result.intervention.id !== id ||
        result.intervention.originatingSessionId !== context.route?.sessionId
      )
        throw new Error("Unexpected intervention");
      const shown = await intervention(result.intervention);
      if (!shown) throw new Error("Unexpected intervention");
      return { ...result, intervention: shown };
    }
    default:
      throw new Error("Unexpected chat feature");
  }
}
