export const SESSION_BACKGROUND_COMMAND_REASON_MAX_BYTES = 512;

export function boundedSessionBackgroundCommandReason(value: string, label: string): string {
  const normalized = value.trim();
  let bounded = "";
  let bytes = 0;
  for (const character of normalized) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > SESSION_BACKGROUND_COMMAND_REASON_MAX_BYTES) break;
    bounded += character;
    bytes += characterBytes;
  }
  if (!bounded) throw new Error(`${label} must not be empty`);
  return bounded;
}

export type SessionCommandIdentity = {
  accountId: string;
  workspaceId: string;
  sessionId: string;
  commandId: string;
};
