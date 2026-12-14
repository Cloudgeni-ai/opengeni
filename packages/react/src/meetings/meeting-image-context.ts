/**
 * What a meeting keeps of a captured window besides its picture. Its own
 * module, so the recorder can use it without the recordings client.
 */
import { RECORDING_IMAGE_TEXT_MAX_CHARS, type RecordingImageContext } from "@opengeni/contracts";
import type { DesktopAppShot } from "@opengeni/sdk/desktop-bridge";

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
