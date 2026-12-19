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
): Promise<MediaStreamTrack> {
  const media =
    kind === "screen"
      ? await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 5, max: 15 } },
          audio: false,
        })
      : await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: "environment" },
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
