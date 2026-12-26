import {
  activeSessionAccess,
  adminAccessDurationHours,
  sessionAccessConcerns,
  type AdminAccessDuration,
  type SessionAccessReach,
} from "@opengeni/react/session-admin-access-model";
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniClient, SessionAdminAccess } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/**
 * Full access for one session (named "admin access" in the API), as the web
 * header offers it: whether it is on, how far it reaches, until when, that it
 * just ended, and giving or ending it. Null while loading, on servers without
 * it, and for people with nothing to see or do about it.
 */
export type SessionFullAccess = {
  state: SessionAdminAccess;
  /** Tells whether it was given. */
  grant: (reach: SessionAccessReach, duration: AdminAccessDuration) => Promise<boolean>;
  /** Approve a waiting action and give it here: both, or neither. Rejects when it wasn't done. */
  approve: (approvalId: string) => Promise<void>;
  revoke: () => Promise<boolean>;
  /** Stop saying that access ended. */
  dismissEnded: () => Promise<boolean>;
};

const succeeded = (done: Promise<void>): Promise<boolean> =>
  done.then(
    () => true,
    () => false,
  );

export function useSessionFullAccess(
  client: ChatClient<OpenGeniClient>,
  workspaceId: string,
  sessionId: string,
): SessionFullAccess | null {
  const [state, setState] = useState<SessionAdminAccess | null>(null);
  const [reloads, setReloads] = useState(0);
  const busy = useRef(false);
  // The chat on screen: a late answer for another one is dropped.
  const shown = useRef("");
  shown.current = `${workspaceId}/${sessionId}`;
  useEffect(() => {
    setState(null);
  }, [sessionId, workspaceId]);
  useEffect(() => {
    let current = true;
    client
      .getSessionAdminAccess(workspaceId, sessionId)
      .then((value) => {
        if (current) setState(value);
      })
      // Older servers, or no access to read it: nothing to show.
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [client, reloads, sessionId, workspaceId]);

  // When a time limit is reached, read it again: the badge goes away and the chat says so.
  const expiresAt = state ? (activeSessionAccess(state)?.expiresAt ?? null) : null;
  useEffect(() => {
    if (!expiresAt) return;
    const delay = Date.parse(expiresAt) - Date.now();
    if (!Number.isFinite(delay)) return;
    const timer = setTimeout(
      () => setReloads((count) => count + 1),
      Math.min(Math.max(delay + 1_000, 0), 2_147_000_000),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);

  const change = useCallback(
    async (send: () => Promise<SessionAdminAccess>) => {
      if (busy.current) throw new Error("Another change is on its way. Try again in a moment.");
      busy.current = true;
      const chat = `${workspaceId}/${sessionId}`;
      try {
        const value = await send();
        if (shown.current === chat) setState(value);
      } catch (error) {
        // It may have been done although the answer was lost.
        setReloads((count) => count + 1);
        throw error;
      } finally {
        busy.current = false;
      }
    },
    [sessionId, workspaceId],
  );

  return useMemo(() => {
    if (!state || !sessionAccessConcerns(state)) return null;
    const give = async (reach: SessionAccessReach, duration: AdminAccessDuration) => {
      const input = { durationHours: adminAccessDurationHours(duration) };
      await change(async () =>
        reach === "workspace"
          ? await client.grantSessionWorkspaceAccess(workspaceId, sessionId, input)
          : await client.grantSessionAdminAccess(workspaceId, sessionId, input),
      );
    };
    const end = async (endedOnly: boolean) =>
      await succeeded(
        change(
          async () => await client.revokeSessionAdminAccess(workspaceId, sessionId, { endedOnly }),
        ),
      );
    return {
      state,
      grant: async (reach, duration) => await succeeded(give(reach, duration)),
      approve: async (approvalId) =>
        await change(async () => {
          const request = { approvalId, clientEventId: crypto.randomUUID() };
          const done = await client.approveWithWorkspaceAccess(workspaceId, sessionId, request);
          return done.access;
        }),
      revoke: async () => await end(false),
      dismissEnded: async () => await end(true),
    };
  }, [change, client, sessionId, state, workspaceId]);
}
