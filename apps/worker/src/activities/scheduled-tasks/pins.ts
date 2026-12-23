import type {
  McpConnectionAccountSelection,
  ScheduledTaskDegradedAccount,
} from "@opengeni/contracts";
import type { ConnectionAccountSelectionError } from "@opengeni/core";

export function scheduledPinKey(pin: { serverId: string; connectionId: string | null }): string {
  return JSON.stringify([pin.serverId, pin.connectionId]);
}

/**
 * The pinned accounts an account-selection failure names. When the owner lost
 * workspace access, none of their pinned accounts can be used.
 */
export function scheduledStalePins(
  pins: readonly McpConnectionAccountSelection[],
  failure: ConnectionAccountSelectionError,
): ScheduledTaskDegradedAccount[] {
  const pinKeys = new Set(pins.map(scheduledPinKey));
  const named = failure.diagnostic.accounts.flatMap((account) =>
    pinKeys.has(scheduledPinKey(account))
      ? [{ serverId: account.serverId, connectionId: account.connectionId, reason: account.reason }]
      : [],
  );
  if (named.length > 0) return named;
  if (failure.diagnostic.reason === "owner_access_unavailable") {
    return pins.map((pin) => ({
      serverId: pin.serverId,
      connectionId: pin.connectionId,
      reason: "owner_access_unavailable" as const,
    }));
  }
  return [];
}
