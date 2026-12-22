import type { ChatClient, ChatSession } from "@opengeni/sdk";
import { useEffect, useRef, useState } from "react";

import type { AppContextValue } from "../app-context";

/**
 * Send the open chat's read receipt: once per chat and event (`frontier`), with
 * one retry. A receipt that failed twice is released, so a later focus or
 * navigation can send it again. `onRead` must be stable: a new one drops the
 * retry of a request in flight.
 */
export function useSessionReadReceipt(input: {
  client: Pick<ChatClient, "updateSessionAttention">;
  workspaceId: string;
  sessionId: string | null;
  frontier: string | null;
  throughSequence: number;
  /** The chat is unread and genuinely in front. */
  eligible: boolean;
  captureWorkspaceInvocation: AppContextValue["captureWorkspaceInvocation"];
  ownsWorkspaceInvocation: AppContextValue["ownsWorkspaceInvocation"];
  onRead: (updated: ChatSession, frontier: string) => void;
}): void {
  const {
    client,
    workspaceId,
    sessionId,
    frontier,
    throughSequence,
    eligible,
    captureWorkspaceInvocation,
    ownsWorkspaceInvocation,
    onRead,
  } = input;
  const acknowledged = useRef<string | null>(null);
  const retried = useRef<string | null>(null);
  const [retryRevision, setRetryRevision] = useState(0);
  // Same-value list/focus projections must not invalidate an in-flight retry.
  useEffect(() => {
    if (!sessionId || !frontier || acknowledged.current === frontier || !eligible) return;
    let active = true;
    const acceptedTransition = captureWorkspaceInvocation(workspaceId);
    if (!acceptedTransition) return;
    acknowledged.current = frontier;
    void client
      .updateSessionAttention(workspaceId, sessionId, {
        unread: false,
        acknowledgedThroughSequence: throughSequence,
      })
      .then((updated) => {
        if (ownsWorkspaceInvocation(workspaceId, acceptedTransition)) onRead(updated, frontier);
      })
      .catch(() => {
        // Retry one transient failure for this exact frontier. Keeping the
        // receipt after the second failure prevents a permanent 4xx/5xx from
        // becoming an unbounded request and log loop.
        if (
          active &&
          ownsWorkspaceInvocation(workspaceId, acceptedTransition) &&
          acknowledged.current === frontier &&
          retried.current !== frontier
        ) {
          retried.current = frontier;
          acknowledged.current = null;
          setRetryRevision((revision) => revision + 1);
          return;
        }
        // A transient failure must never resurrect a dot the user already
        // cleared. Release the attempt receipt so a later focus/navigation
        // can retry this exact frontier; a reload still reads durable truth
        // if both attempts failed.
        if (acknowledged.current === frontier) acknowledged.current = null;
      });
    return () => {
      active = false;
    };
  }, [
    captureWorkspaceInvocation,
    client,
    eligible,
    frontier,
    onRead,
    ownsWorkspaceInvocation,
    retryRevision,
    sessionId,
    throughSequence,
    workspaceId,
  ]);
}
