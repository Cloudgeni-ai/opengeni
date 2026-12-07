import { connectionCardNoticeKey } from "@opengeni/contracts";
import { listInboxItems, type Database } from "@opengeni/db";
import { appendAndPublishEvents, type EventBus } from "@opengeni/events";

/** A notice key a finished connection card may have opened. */
export type ConnectionCardWithdrawalKey = {
  key: string;
  /**
   * The key names one account, so its notices close in the person's chats in
   * every workspace. A capability or server is set up per workspace, so its
   * notices close only in that workspace's chats.
   */
  accountWide: boolean;
};

type InboxNotice = {
  kind: string;
  sourceKey: string;
  sessionId: string;
  workspaceId: string;
};

/**
 * The chats whose notices to withdraw once a card is done, with the keys for
 * each: the card's own chat always, and the person's other chats with an open
 * notice under one of the keys, within the scope that key covers.
 * Setup finished away from any card (a sign-in callback) has no own chat.
 */
export function connectionCardWithdrawals(
  origin: { workspaceId: string; sessionId: string | null },
  keys: readonly ConnectionCardWithdrawalKey[],
  items: readonly InboxNotice[],
): Map<string, { workspaceId: string; keys: Set<string> }> {
  const wanted = new Map(keys.map((entry) => [entry.key, entry.accountWide]));
  const sessions = new Map<string, { workspaceId: string; keys: Set<string> }>(
    origin.sessionId
      ? [[origin.sessionId, { workspaceId: origin.workspaceId, keys: new Set(wanted.keys()) }]]
      : [],
  );
  for (const item of items) {
    if (item.kind !== "notification" || !wanted.has(item.sourceKey)) continue;
    if (item.workspaceId !== origin.workspaceId && !wanted.get(item.sourceKey)) continue;
    const entry = sessions.get(item.sessionId) ?? {
      workspaceId: item.workspaceId,
      keys: new Set<string>(),
    };
    entry.keys.add(item.sourceKey);
    sessions.set(item.sessionId, entry);
  }
  return sessions;
}

/**
 * Withdraw the notices a finished connection card opened: in its own chat,
 * and (unless `thisChatOnly`) in the person's other chats waiting on the same
 * connection. Never fails the caller.
 */
export async function withdrawConnectionCardNotices(
  deps: { db: Database; bus: EventBus },
  person: { accountId: string; subjectId: string },
  origin: { workspaceId: string; sessionId: string | null },
  keys: readonly ConnectionCardWithdrawalKey[],
  options: { thisChatOnly?: boolean } = {},
): Promise<void> {
  const sessions = connectionCardWithdrawals(
    origin,
    keys,
    options.thisChatOnly ? [] : await listInboxItems(deps.db, person).catch(() => []),
  );
  for (const [id, entry] of sessions) {
    await appendAndPublishEvents(
      deps.db,
      deps.bus,
      entry.workspaceId,
      id,
      [...entry.keys].map((key) => ({
        type: "session.notification.withdrawn" as const,
        payload: { key },
      })),
    ).catch(() => undefined);
  }
}

/**
 * The notice keys a connection card for this capability may have opened: the
 * capability's own, and for a server the agent asked to add, its address.
 */
export function capabilityConnectionCardKeys(capability: {
  id: string;
  endpointUrl?: string | null | undefined;
}): ConnectionCardWithdrawalKey[] {
  return [
    {
      key: connectionCardNoticeKey({
        providerDomain: "",
        capability: { id: capability.id },
      }),
      accountWide: false,
    },
    ...(capability.endpointUrl
      ? [
          {
            key: connectionCardNoticeKey({
              providerDomain: "",
              setupRequest: { endpointUrl: capability.endpointUrl },
            }),
            accountWide: false,
          },
        ]
      : []),
  ];
}
