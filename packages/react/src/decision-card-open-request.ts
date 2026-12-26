// What a question or an approval in the stack asks, read from its chat. The
// card behind the one on screen is read ahead, and what was read stays while
// the card is in the stack, so it is there at once when the card comes back.
// No DOM and no React Native: web, desktop and phone read them alike.
import type { DecisionCard } from "@opengeni/sdk";
import { useCallback, useEffect, useState } from "react";

import { approvalAccessMissing } from "./approval-review-model";
import type { StandingApproval } from "./approvals";
import {
  answeredOnCard,
  isRequestCard,
  readDecisionCardRequest,
  type DecisionCardRequestsClient,
  type OpenDecisionCardRequest,
  type RequestMove,
} from "./decision-card-requests";
import { workspaceAccessApproval } from "./session-admin-access-model";

export {
  answeredOnCard,
  editedApprovalMove,
  isRequestCard,
  questionMove,
  requestWordsMove,
  type DecisionCardRequestsClient,
  type OpenDecisionCardRequest,
  type RequestMove,
} from "./decision-card-requests";

export type OpenRequestState =
  | { state: "loading" | "failed" | "gone" }
  | { state: "open"; open: OpenDecisionCardRequest };

type Read = { result: Promise<OpenRequestState>; settled: OpenRequestState | null };

const LOADING: OpenRequestState = { state: "loading" };
/** More than a person has open at once; older ones are read again. */
const READS_MAX = 50;
const reads = new WeakMap<DecisionCardRequestsClient, Map<string, Read>>();

// A Skill that moved since is approved as what it is now.
const keyOf = ({ id, request }: DecisionCard) =>
  [
    id,
    request?.round ?? 0,
    request?.skill?.expectedScopeVersion ?? 0,
    request?.skill?.expectedRevisionId ?? "",
  ].join(":");

/**
 * Whether the account now has the access its card asked for. A read that fails
 * says no, and the chat asks.
 */
export async function accessAllowedSince(
  client: Pick<DecisionCardRequestsClient, "getToolActionReview">,
  card: Pick<DecisionCard, "workspaceId" | "sessionId">,
  approvalId: string,
): Promise<boolean> {
  return await approvalAccessMissing(client, { ...card, approvalId }).then(
    (missing) => missing === null,
    () => false,
  );
}

/**
 * The card's second yes, as in the chat: allow this, and give the chat full
 * access in its workspace. Both are one move, so nothing is given before the
 * time to undo it is over.
 */
export function standingApprovalMove(
  open: OpenDecisionCardRequest,
  onMove: (move: RequestMove) => Promise<void | false>,
  whereToTurnOff: string,
): StandingApproval | undefined {
  if (open.kind !== "approval") return undefined;
  const choice = workspaceAccessApproval(
    open.access,
    () => Promise.resolve(),
    () =>
      onMove({
        kind: "approval",
        decision: "approve",
        access: true,
        said: choice?.label ?? "",
      }),
    whereToTurnOff,
  );
  return choice;
}

function read(client: DecisionCardRequestsClient, card: DecisionCard): Read | null {
  if (!isRequestCard(card)) return null;
  const known = reads.get(client) ?? new Map<string, Read>();
  reads.set(client, known);
  const key = keyOf(card);
  const before = known.get(key);
  if (before) return before;
  const begun: Read = {
    settled: null,
    result: readDecisionCardRequest(client, card).then(
      (open): OpenRequestState => {
        begun.settled = open ? { state: "open", open } : { state: "gone" };
        return begun.settled;
      },
      (): OpenRequestState => {
        // Asked for again next time.
        if (known.get(key) === begun) known.delete(key);
        return { state: "failed" };
      },
    ),
  };
  known.set(key, begun);
  for (const old of known.keys()) {
    if (known.size <= READS_MAX) break;
    known.delete(old);
  }
  return begun;
}

/** What is known already, without reading. */
export function knownRequest(
  client: DecisionCardRequestsClient,
  card: DecisionCard,
): OpenDecisionCardRequest | null {
  const settled = reads.get(client)?.get(keyOf(card))?.settled;
  return settled?.state === "open" ? settled.open : null;
}

export function useOpenRequest(
  client: DecisionCardRequestsClient,
  card: DecisionCard,
): {
  request: OpenRequestState | null;
  retry: () => void;
} {
  const key = answeredOnCard(card) ? keyOf(card) : null;
  const [latest, setRead] = useState<{ key: string; request: OpenRequestState } | null>(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    if (!key) return;
    let shown = true;
    void read(client, card)?.result.then((request) => {
      if (shown) setRead({ key, request });
    });
    return () => {
      shown = false;
    };
    // The key says which request it is; the rest of the card may change around it.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key, tries]);
  const retry = useCallback(() => {
    reads.get(client)?.delete(keyOf(card));
    setRead(null);
    setTries((now) => now + 1);
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [client, key]);
  if (!key) return { request: null, retry };
  const settled = reads.get(client)?.get(key)?.settled;
  return { request: settled ?? (latest?.key === key ? latest.request : LOADING), retry };
}
