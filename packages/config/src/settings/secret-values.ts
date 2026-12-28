export function usableDeploymentSecret(value: string | null | undefined): string | undefined {
  return isUsableVoiceInputSecret(value) ? value : undefined;
}

/**
 * Reject empty / template secrets so `.env.example` placeholders like
 * `your-key` cannot advertise voice input as available and then 401 upstream.
 */
export function isUsableVoiceInputSecret(value: string | null | undefined): value is string {
  if (value == null) return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const normalized = trimmed.toLowerCase();
  if (
    normalized === "your-key" ||
    normalized === "your_key" ||
    normalized === "changeme" ||
    normalized === "replace-me" ||
    normalized === "xxx" ||
    normalized.startsWith("your-") ||
    normalized.startsWith("your_")
  ) {
    return false;
  }
  return true;
}
