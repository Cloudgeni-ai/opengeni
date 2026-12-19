/**
 * Live video for a voice call in a browser: the camera (the rear one on a
 * phone, to show what is in front of you) or a screen, which the voice model
 * sees live.
 */

/** Whether this browser can share a screen. */
export function screenShareSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function"
  );
}

/** Whether this browser can share a camera. */
export function cameraShareSupported(): boolean {
  return (
    typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function"
  );
}

/**
 * Ask for a camera or screen track. Modest resolution and frame rate: the
 * voice model samples the view, so more pixels only cost bandwidth.
 */
export async function acquireRealtimeVideoTrack(
  kind: "camera" | "screen",
  facing: "user" | "environment" = "environment",
): Promise<MediaStreamTrack> {
  const media =
    kind === "screen"
      ? await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 5, max: 15 } },
          audio: false,
        })
      : await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facing },
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 15, max: 30 },
          },
          audio: false,
        });
  const [track] = media.getVideoTracks();
  if (!track) {
    media.getTracks().forEach((candidate) => candidate.stop());
    throw new Error("No video track is available");
  }
  for (const other of media.getTracks()) if (other !== track) other.stop();
  return track;
}

/**
 * The camera facing the other way from `current`, to replace it on the call.
 * Phones that can't open both cameras at once get `current` stopped first;
 * the call then shares the new one (or stops sharing if it fails).
 */
export async function acquireFlippedCameraTrack(
  current: MediaStreamTrack,
): Promise<MediaStreamTrack> {
  const facing = current.getSettings?.().facingMode === "user" ? "environment" : "user";
  try {
    return await acquireRealtimeVideoTrack("camera", facing);
  } catch (error) {
    const name = typeof error === "object" && error !== null && "name" in error ? error.name : null;
    if (name !== "NotReadableError" && name !== "AbortError") throw error;
    current.stop();
    return await acquireRealtimeVideoTrack("camera", facing);
  }
}
