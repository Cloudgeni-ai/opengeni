/** Why CUA's screen capture gave no usable picture of a window, keyed by
 * the capture failure, for the message once it is tried again and fails. */
export const captureReasons = new WeakMap<Error, string>();

/** CUA's own reason for a window capture it could not make, in a few words:
 * its code with its short reason, or the sizes it found not to match. File
 * paths are left out, and the text is cut short. */
export function captureFailureReason(error: unknown): string | null {
  if (typeof error === "string") return shortCaptureReason(error);
  if (error === null || typeof error !== "object") return null;
  const entry = error as Record<string, unknown>;
  const code = typeof entry.code === "string" ? entry.code : "";
  const size = (value: unknown): string | null => {
    if (value === null || typeof value !== "object") return null;
    const { width, height } = value as Record<string, unknown>;
    return typeof width === "number" && typeof height === "number"
      ? `${Math.round(width)}x${Math.round(height)}`
      : null;
  };
  if (code === "px_frame_mismatch") {
    const captured = size(entry.capture_size);
    const window = size(entry.window_bounds);
    return captured && window
      ? `its image (${captured} pixels) does not fit the window's size (${window})`
      : "its image does not fit the window's size";
  }
  const reason =
    typeof entry.reason === "string"
      ? entry.reason
      : typeof entry.message === "string"
        ? entry.message
        : "";
  return shortCaptureReason([code, reason].filter(Boolean).join(": "));
}

function shortCaptureReason(text: string): string | null {
  const plain = text
    .replace(/(?<![\w.])(?:~|[A-Za-z]:)?[\\/][^\s"'`,;()]+/gu, "<path>")
    .replace(/\s+/gu, " ")
    .trim();
  if (!plain) return null;
  return plain.length > 160 ? `${plain.slice(0, 159)}…` : plain;
}
