/** What the transport said when no answer came: its code (ECONNRESET) and message. */
export function transportFailure(error: unknown): {
  providerCode?: string;
  providerMessage?: string;
} {
  if (!(error instanceof Error)) return {};
  const code = (error as { code?: unknown }).code;
  const cause = (error as { cause?: unknown }).cause;
  const causeCode =
    cause && typeof cause === "object" ? (cause as { code?: unknown }).code : undefined;
  const transportCode = typeof code === "string" ? code : causeCode;
  return {
    ...(typeof transportCode === "string" && transportCode ? { providerCode: transportCode } : {}),
    providerMessage: `${error.name}: ${error.message}`.slice(0, 2_000),
  };
}
