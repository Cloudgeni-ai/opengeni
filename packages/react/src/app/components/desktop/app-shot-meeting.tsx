// An app-shot taken while this page records a meeting goes to the meeting, at
// the recorded time the shortcut was pressed. Loaded only when that happens,
// so the app shell doesn't carry the recordings client.
import { RECORDING_IMAGE_TEXT_MAX_CHARS, type RecordingImageContext } from "@opengeni/contracts";
import type { DesktopAppShot, DesktopBridge } from "@opengeni/sdk/desktop-bridge";
import { addRecordingImage } from "@opengeni/sdk/recordings";
import {
  recordingImagesChanged,
  recordingsClientFor,
  type RecordingsClientLike,
} from "../../../hooks/use-recordings";
import { prepareMeetingImage } from "../../../meetings/meeting-image-file";
import { formatClock } from "../../../recordings-model";
import { toast } from "../../lib/toast";

type AppShotsBridge = NonNullable<DesktopBridge["appShots"]>;

type ImageClient = Required<
  Pick<
    RecordingsClientLike,
    "createRecordingImage" | "completeRecordingImage" | "deleteRecordingImage"
  >
>;

/** The recordings client over the app's SDK client, when its server takes meeting images. */
function imageClient(base: object): ImageClient | null {
  const client = recordingsClientFor(base);
  return client &&
    typeof client.createRecordingImage === "function" &&
    typeof client.completeRecordingImage === "function" &&
    typeof client.deleteRecordingImage === "function"
    ? (client as ImageClient)
    : null;
}

/** What a meeting keeps of the captured window besides its picture. */
export function meetingImageContext(shot: DesktopAppShot): RecordingImageContext {
  const text = shot.text?.trim() ? shot.text : undefined;
  const cut = text !== undefined && text.length > RECORDING_IMAGE_TEXT_MAX_CHARS;
  const app = shot.app.trim().slice(0, 200);
  return {
    ...(app ? { app } : {}),
    ...(shot.title ? { title: shot.title.slice(0, 1_000) } : {}),
    ...(text !== undefined
      ? { text: cut ? text.slice(0, RECORDING_IMAGE_TEXT_MAX_CHARS) : text }
      : {}),
    ...(shot.textTruncated || cut ? { textTruncated: true } : {}),
    ...(shot.browser?.url && shot.browser.url.length <= 4_096 ? { url: shot.browser.url } : {}),
  };
}

/** Captures added to a meeting this visit, by image, while they can still go to a chat instead. */
const added = new Map<string, { shot: DesktopAppShot; recordingId: string; workspaceId: string }>();
const ADDED_KEPT = 10;

/**
 * Add the capture to the meeting and say so: a toast here, and the app's
 * notification while its window is away. One that can't be added goes to a
 * chat (`toChat`) rather than being lost.
 */
export async function addShotToMeeting(options: {
  base: object;
  bridge: AppShotsBridge;
  shot: DesktopAppShot;
  meeting: { recordingId: string; workspaceId: string };
  positionMilliseconds: number;
  toChat: () => boolean;
}): Promise<void> {
  const { bridge, shot, meeting, positionMilliseconds: position } = options;
  try {
    const client = imageClient(options.base);
    if (!client) throw new Error("This server doesn't keep images with meetings.");
    const prepared = await prepareMeetingImage(
      new Blob([new Uint8Array(shot.image)], { type: shot.mimeType }),
    );
    const image = await addRecordingImage({
      client,
      workspaceId: meeting.workspaceId,
      recordingId: meeting.recordingId,
      image: prepared.image,
      mimeType: prepared.mimeType,
      width: prepared.width,
      height: prepared.height,
      positionMilliseconds: position,
      source: "screenshot",
      capturedAt: new Date(shot.capturedAt),
      context: meetingImageContext(shot),
    });
    added.set(image.id, {
      shot,
      recordingId: meeting.recordingId,
      workspaceId: meeting.workspaceId,
    });
    for (const id of added.keys()) {
      if (added.size <= ADDED_KEPT) break;
      added.delete(id);
    }
    void recordingImagesChanged(meeting.recordingId);
    toast.success(`Added to the meeting at ${formatClock(position)}`, {
      action: {
        label: "Send to chat instead",
        onClick: () => void moveShotToChat(options.base, image.id, () => options.toChat()),
      },
    });
    bridge.meetingImage?.({
      kind: "added",
      imageId: image.id,
      positionMilliseconds: position,
      app: shot.app,
    });
  } catch {
    if (options.toChat()) {
      toast.error("Couldn't add the screenshot to the meeting, so it's in a chat instead.");
      bridge.meetingImage?.({ kind: "failed", message: "The upload didn't go through." });
    }
  }
}

/** Take a capture added this visit back out of its meeting and into a composer. */
export async function moveShotToChat(
  base: object,
  imageId: string,
  toChat: (shot: DesktopAppShot) => boolean,
): Promise<void> {
  const entry = added.get(imageId);
  if (!entry || !toChat(entry.shot)) return;
  added.delete(imageId);
  try {
    await imageClient(base)?.deleteRecordingImage(entry.workspaceId, entry.recordingId, imageId);
    void recordingImagesChanged(entry.recordingId);
  } catch {
    toast.error("It's in the chat, but couldn't be removed from the meeting.");
  }
}
