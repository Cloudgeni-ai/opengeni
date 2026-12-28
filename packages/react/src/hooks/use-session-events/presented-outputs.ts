import { type SessionEvent, isPresentedSessionToolCall } from "@opengeni/sdk";

export function notePresentedCalls(events: readonly SessionEvent[], ids: Set<string>): void {
  for (const event of events) {
    if (event.type !== "agent.toolCall.created") continue;
    const payload = event.payload as Record<string, unknown> | null;
    if (typeof payload?.id === "string" && isPresentedSessionToolCall(payload)) {
      ids.add(payload.id);
    }
  }
}
