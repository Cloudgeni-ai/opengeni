// The system notification for a capture taken during a meeting, when the
// app's window wasn't brought forward for it.

export interface MeetingImageNotice {
  title: string;
  body: string;
  /** Clicking it moves the image to a chat. */
  movesToChat: boolean;
}

/** "12:34", or "1:02:03" from an hour on. */
export function meetingClock(milliseconds: number): string {
  const total = Math.max(0, Math.floor(milliseconds / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/**
 * What to tell the person about a `DesktopAppShotMeetingImage` the page
 * sent, or null for anything else.
 */
export function meetingImageNotice(value: unknown): MeetingImageNotice | null {
  if (!value || typeof value !== "object") return null;
  const result = value as Record<string, unknown>;
  // Hosts without chats say so; older pages leave it out and have chats.
  const toChat = result.toChat !== false;
  if (result.kind === "added") {
    if (typeof result.imageId !== "string" || !result.imageId) return null;
    if (typeof result.positionMilliseconds !== "number") return null;
    if (!Number.isFinite(result.positionMilliseconds)) return null;
    const app = typeof result.app === "string" ? result.app.trim().slice(0, 100) : "";
    const window = app ? `The ${app} window` : "The window";
    return {
      title: `Added to the meeting at ${meetingClock(result.positionMilliseconds)}`,
      body: toChat ? `${window}. Click to send it to a chat instead.` : `${window}.`,
      movesToChat: toChat,
    };
  }
  if (result.kind === "failed") {
    const message = typeof result.message === "string" ? result.message.trim().slice(0, 300) : "";
    return {
      title: "Couldn't add the screenshot to the meeting",
      body: toChat ? `${message ? `${message} ` : ""}It's in a chat instead.` : message,
      movesToChat: false,
    };
  }
  return null;
}
