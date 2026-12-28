import { OpenGeniApiError } from "../errors";
import type { SessionMcpCredentialUpdateInput } from "../types";
import type { ProxyClient, SessionProxyMessageInput } from "./types";

/** Ledger entries that become (or join) messages and so accept `modelContext`. */
const REALTIME_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  "delegation_call",
  "user_transcript",
  "assistant_transcript",
]);

type RealtimeMessageEntry = Record<string, unknown> & {
  kind: NonNullable<SessionProxyMessageInput["realtimeKind"]>;
};

export function isRealtimeMessage(entry: unknown): entry is RealtimeMessageEntry {
  return (
    entry !== null &&
    typeof entry === "object" &&
    REALTIME_MESSAGE_KINDS.has((entry as { kind?: unknown }).kind as string)
  );
}

export function hasRealtimeMessages(body: Record<string, unknown>): boolean {
  return Array.isArray(body.entries) && body.entries.some(isRealtimeMessage);
}

/**
 * Best-effort standalone rotation before work starts without a message body to
 * carry it (a voice call, resume, retry, queue steer). Opengeni refuses it
 * while a turn is running; that turn's message already refreshed them.
 */
export async function refreshSessionCredentials(
  client: ProxyClient,
  workspaceId: string,
  sessionId: string,
  updates: SessionMcpCredentialUpdateInput[],
  call: { signal: AbortSignal },
): Promise<void> {
  if (updates.length === 0) return;
  try {
    const servers = (await client.getSession(workspaceId, sessionId, call)).mcpServers ?? [];
    const rotations = updates.flatMap((update) => {
      const server = servers.find((candidate) => candidate.id === update.id);
      return server
        ? [
            {
              id: update.id,
              expectedCredentialVersion: server.credentialVersion,
              expectedServerUrl: server.url,
              headers: update.headers,
            },
          ]
        : [];
    });
    if (rotations.length === 0) return;
    await client.rotateSessionMcpCredentials(workspaceId, sessionId, {
      operationKey: crypto.randomUUID(),
      updates: rotations,
    });
  } catch (error) {
    if (!(error instanceof OpenGeniApiError)) throw error;
  }
}
