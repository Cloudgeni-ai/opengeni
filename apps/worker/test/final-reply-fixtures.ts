import { finalReplyNudge } from "../src/activities/agent-turn/final-reply";

export function hasFinalReplyNudge(history: readonly unknown[], turnId: string): boolean {
  const text = finalReplyNudge(turnId).content[0]!.text;
  return history.some((item) => {
    const message = item as { role?: unknown; content?: unknown } | null;
    return (
      message?.role === "developer" &&
      Array.isArray(message.content) &&
      message.content.some(
        (part: { type?: unknown; text?: unknown }) =>
          part?.type === "input_text" && part.text === text,
      )
    );
  });
}
