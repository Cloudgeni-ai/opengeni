/**
 * Screenshots from the desktop app's shortcut, taken while this page records
 * a meeting: each goes to the meeting at the recorded time the shortcut was
 * pressed. Any host that records meetings in a desktop app built on the
 * Opengeni desktop kit gets this; a host with chats can still send one to a
 * chat instead. Loaded only when a capture arrives, so the recorder provider
 * doesn't carry the recordings client.
 */
import { RECORDING_IMAGE_TEXT_MAX_CHARS, type RecordingImageContext } from "@opengeni/contracts";
import type {
  DesktopAppShot,
  DesktopAppShotResult,
  DesktopBridge,
} from "@opengeni/sdk/desktop-bridge";
import { addRecordingImage } from "@opengeni/sdk/recordings";
import { toast } from "sonner";
import {
  recordingImagesChanged,
  recordingsClientFor,
  type RecordingsClientLike,
} from "../hooks/use-recordings";
import { createOpenGeniText, type OpenGeniText } from "../messages/runtime";
import { formatClock } from "../recordings-model";
import { prepareMeetingImage } from "./meeting-image-file";

/** The host's text, or English outside every messages provider. */
type HostText = OpenGeniText | null;
let english: OpenGeniText | undefined;
const textOf = (msg: HostText): OpenGeniText => msg ?? (english ??= createOpenGeniText());

type AppShotsBridge = NonNullable<DesktopBridge["appShots"]>;

type ImageClient = Required<
  Pick<
    RecordingsClientLike,
    "createRecordingImage" | "completeRecordingImage" | "deleteRecordingImage"
  >
>;

/** The recordings client over the host's SDK client, when its server takes meeting images. */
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
 * notification while its window is away. With a chat to go to (`toChat`
 * not null), the toast offers it instead, and one that can't be added goes
 * there rather than being lost.
 */
export async function addShotToMeeting(options: {
  base: object;
  bridge: AppShotsBridge;
  shot: DesktopAppShot;
  meeting: { recordingId: string; workspaceId: string };
  positionMilliseconds: number;
  /** Sends the capture to a chat; false when it couldn't. Null in a host without chats. */
  toChat: ((shot: DesktopAppShot) => boolean) | null;
  msg: HostText;
}): Promise<void> {
  const { bridge, shot, meeting, positionMilliseconds: position, toChat } = options;
  const msg = textOf(options.msg);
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
    void recordingImagesChanged(meeting.recordingId);
    const time = formatClock(position);
    if (toChat) {
      added.set(image.id, {
        shot,
        recordingId: meeting.recordingId,
        workspaceId: meeting.workspaceId,
      });
      for (const id of added.keys()) {
        if (added.size <= ADDED_KEPT) break;
        added.delete(id);
      }
      toast.success(msg("meetings.screenshots.addedAt", { time }), {
        action: {
          label: msg("meetings.screenshots.sendToChatInstead"),
          onClick: () => void moveShotToChat(options.base, image.id, toChat, msg),
        },
      });
    } else {
      toast.success(msg("meetings.screenshots.addedAt", { time }));
    }
    bridge.meetingImage?.({
      kind: "added",
      imageId: image.id,
      positionMilliseconds: position,
      app: shot.app,
      toChat: toChat !== null,
    });
  } catch {
    if (toChat?.(shot)) {
      toast.error(msg("meetings.screenshots.couldntAddSoInChat"));
      bridge.meetingImage?.({ kind: "failed", message: "The upload didn't go through." });
      return;
    }
    toast.error(msg("meetings.screenshots.couldntAdd"), {
      description: msg("meetings.screenshots.uploadDidntGoThrough"),
    });
    bridge.meetingImage?.({
      kind: "failed",
      message: "The upload didn't go through.",
      toChat: false,
    });
  }
}

/** Take a capture added this visit back out of its meeting and into a chat. */
export async function moveShotToChat(
  base: object,
  imageId: string,
  toChat: (shot: DesktopAppShot) => boolean,
  hostText: HostText,
): Promise<void> {
  const msg = textOf(hostText);
  const entry = added.get(imageId);
  if (!entry || !toChat(entry.shot)) return;
  added.delete(imageId);
  try {
    await imageClient(base)?.deleteRecordingImage(entry.workspaceId, entry.recordingId, imageId);
    void recordingImagesChanged(entry.recordingId);
  } catch {
    toast.error(msg("meetings.screenshots.inChatButNotRemoved"));
  }
}

/**
 * A capture no later part of the page took, in a host without chats: say
 * what happened, and offer the system permission a capture needs.
 */
export function explainUnhandledShot(
  bridge: AppShotsBridge,
  result: DesktopAppShotResult,
  hostText: HostText,
): void {
  const msg = textOf(hostText);
  if (result.ok) {
    toast(msg("meetings.screenshots.onlyWhileRecording"));
    return;
  }
  if (result.code === "permission" && result.permission) {
    const permission = result.permission;
    toast.error(
      permission === "screenRecording"
        ? msg("meetings.screenshots.allowScreenRecording")
        : msg("meetings.screenshots.allowAccessibility"),
      {
        action: {
          label: msg("meetings.screenshots.allow"),
          onClick: () => void bridge.requestPermission(permission).catch(() => undefined),
        },
      },
    );
  } else if (result.code === "no_window") {
    toast(msg("meetings.screenshots.noWindow"));
  } else {
    toast.error(msg("meetings.screenshots.couldntCapture"));
  }
}
