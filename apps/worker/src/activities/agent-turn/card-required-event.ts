import { appendSessionEventsForTurnAttempt } from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import type { CardRequiredPoster } from "@opengeni/runtime";

type AppendEvents = typeof appendSessionEventsForTurnAttempt;
type PublishEvents = typeof publishDurableSessionEvents;

export type CardRequiredEventInput = {
  db: Parameters<AppendEvents>[0];
  bus: Parameters<PublishEvents>[0];
  workspaceId: string;
  sessionId: string;
  turnId: string;
  executionGeneration: number;
  attemptId: string;
  append?: AppendEvents;
  publish?: PublishEvents;
};

/**
 * Records that a tool of the calling turn was refused for a missing verified
 * card (`sandbox.card_required`), once per turn attempt: later refusals in the
 * same attempt add nothing. The chat draws its Add a card prompt from this
 * event, which stays in the conversation, so a chat opened again after its
 * turn settled still shows the prompt (the refused tool result is one of the
 * turn's steps, which such a read leaves out). The append runs under the
 * attempt fence, so a replaced turn records nothing.
 */
export function cardRequiredEventPoster(input: CardRequiredEventInput): CardRequiredPoster {
  const append = input.append ?? appendSessionEventsForTurnAttempt;
  const publish = input.publish ?? publishDurableSessionEvents;
  let recorded: Promise<void> | null = null;
  return (toolName) => {
    recorded ??= (async () => {
      const appended = await append(
        input.db,
        input.workspaceId,
        input.sessionId,
        input.turnId,
        input.executionGeneration,
        input.attemptId,
        [{ type: "sandbox.card_required", payload: { toolName } }],
      );
      await publish(input.bus, input.workspaceId, input.sessionId, appended.events);
    })().catch((error: unknown) => {
      // Not recorded: the next refusal in this attempt tries again.
      recorded = null;
      throw error;
    });
    return recorded;
  };
}
