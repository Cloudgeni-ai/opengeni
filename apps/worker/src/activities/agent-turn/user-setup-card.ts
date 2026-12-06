import { sessionChatUrl, setupCardReader } from "@opengeni/contracts";
import { CONNECTED_MACHINE_CAPABILITY_ID, userSetupCardPayload } from "@opengeni/core";
import { appendTurnCapabilityCardOnce, getSessionTurnSurfaces } from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import type { UserSetupCardPoster } from "@opengeni/runtime";

type AppendCardOnce = typeof appendTurnCapabilityCardOnce;
type PublishEvents = typeof publishDurableSessionEvents;
type TurnSurfaces = typeof getSessionTurnSurfaces;

export type UserSetupCardInput = {
  db: Parameters<AppendCardOnce>[0];
  bus: Parameters<PublishEvents>[0];
  /** Connected Machines are enabled on this deployment; their cards can't help otherwise. */
  connectedMachinesEnabled: boolean;
  /** The web app's base URL, for the chat link the agent can hand out. */
  webBaseUrl: string | null | undefined;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  attemptId: string;
  append?: AppendCardOnce;
  publish?: PublishEvents;
  turnSurfaces?: TurnSurfaces;
};

/**
 * Posts the setup card for a tool refusal the person can fix (see
 * USER_SETUP_BLOCKERS) in the calling turn, at most once per turn and card: a
 * later refusal in the same turn reuses the card already shown. The append
 * runs under the attempt fence, so a replaced turn posts nothing. Resolves
 * "unavailable" when the card can't help on this deployment, and null when it
 * was not posted. Once posted, it says where the person reads this chat (from
 * the turn's surface and the session's latest person-entered surface) and
 * links the chat only when they may read it elsewhere: someone reading it
 * where the card shows, for example inside a host app, needs no link and may
 * not be able to open one.
 */
export function userSetupCardPoster(input: UserSetupCardInput): UserSetupCardPoster {
  const append = input.append ?? appendTurnCapabilityCardOnce;
  const publish = input.publish ?? publishDurableSessionEvents;
  const turnSurfaces = input.turnSurfaces ?? getSessionTurnSurfaces;
  return async (blocker, toolName, options) => {
    if (
      blocker.capabilityId === CONNECTED_MACHINE_CAPABILITY_ID &&
      !input.connectedMachinesEnabled
    ) {
      return "unavailable";
    }
    // A machine card names the machine the agent asked for, so it leads with
    // allowing that machine, and a refusal for another machine gets its own.
    const requestedSandboxId = options?.requestedSandboxId?.toLowerCase() ?? null;
    const payload = userSetupCardPayload(blocker, { toolName, requestedSandboxId });
    if (!payload) return null;
    const appended = await append(
      input.db,
      input.workspaceId,
      input.sessionId,
      input.turnId,
      input.executionGeneration,
      input.attemptId,
      blocker.capabilityId,
      { type: "tool.auth_needed", payload },
      requestedSandboxId,
    );
    await publish(input.bus, input.workspaceId, input.sessionId, appended.events);
    if (!appended.accepted) return null;
    const surfaces = await turnSurfaces(input.db, input.workspaceId, input.turnId).catch(
      () => null,
    );
    const reader = setupCardReader(surfaces?.surface, surfaces?.personSurface);
    return {
      reader,
      chatUrl:
        reader === "here"
          ? null
          : sessionChatUrl(input.webBaseUrl, input.workspaceId, input.sessionId),
    };
  };
}
