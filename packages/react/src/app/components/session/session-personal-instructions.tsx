import { useEffect, useMemo, useState } from "react";
import type { PersonalInstructionChange, SessionEvent } from "@opengeni/sdk";
import type { AppContextValue } from "../../app-context";
import { userErrorText } from "../../../ui/api-error";
import {
  personalInstructionChangeText,
  sessionPersonalInstructionReceipts,
} from "../../lib/session-personal-instructions";
import { PersonalInstructionReceiptCard } from "./personal-instruction-receipt";

/**
 * Cards for the changes the agent made to the signed-in person's own
 * instructions in this chat: Undo for an applied change of the latest turn,
 * Apply or Dismiss while a Review-first suggestion waits. Someone else's
 * change never loads (the API answers only its owner), so it shows nothing.
 */
export function SessionPersonalInstructions({
  context,
  workspaceId,
  events,
  onOpenInstructions,
}: {
  context: AppContextValue;
  workspaceId: string;
  events: readonly SessionEvent[];
  onOpenInstructions?: (() => void) | undefined;
}) {
  const receipts = useMemo(() => sessionPersonalInstructionReceipts(events), [events]);
  const identity = JSON.stringify(receipts);
  const [changes, setChanges] = useState<Map<string, PersonalInstructionChange>>(new Map());
  const [busy, setBusy] = useState<{ id: string; action: "undo" | "apply" | "dismiss" } | null>(
    null,
  );
  const [errors, setErrors] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    const wanted = receipts.slice(-10);
    void Promise.all(
      wanted.map((receipt) =>
        context.client
          .getPersonalInstructionChange(workspaceId, receipt.revisionId)
          .then((change) => [receipt.revisionId, change] as const)
          .catch(() => null),
      ),
    ).then((loaded) => {
      if (!live) return;
      setChanges(new Map(loaded.filter((entry) => entry !== null)));
    });
    return () => {
      live = false;
    };
    // `identity` stands for the receipts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [context.client, workspaceId, identity]);

  const act = async (id: string, action: "undo" | "apply" | "dismiss") => {
    setBusy({ id, action });
    try {
      const change = await context.client.decidePersonalInstructionChange(workspaceId, id, action);
      setChanges((previous) => new Map(previous).set(id, change));
      setErrors((previous) => {
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
    } catch (reason) {
      setErrors((previous) => new Map(previous).set(id, userErrorText(reason)));
    } finally {
      setBusy(null);
    }
  };

  const cards = receipts.flatMap((receipt) => {
    const change = changes.get(receipt.revisionId);
    if (!change) return [];
    // A settled or applied change of an earlier turn is in History, not here.
    if (change.state !== "pending" && !receipt.latestTurn) return [];
    return [{ receipt, change }];
  });
  if (cards.length === 0) return null;
  return (
    <div className="flex flex-col" data-personal-instruction-receipts="">
      {cards.map(({ receipt, change }) => {
        const text = personalInstructionChangeText(change.previousContent, change.revision.content);
        const id = receipt.revisionId;
        return (
          <PersonalInstructionReceiptCard
            key={id}
            state={change.state}
            added={text.added || text.removed || change.revision.content}
            removed={text.added && text.removed ? text.removed : undefined}
            canAct
            busy={busy?.id === id ? busy.action : null}
            error={errors.get(id) ?? null}
            onUndo={() => void act(id, "undo")}
            onApply={() => void act(id, "apply")}
            onDismiss={() => void act(id, "dismiss")}
            onOpenInstructions={onOpenInstructions}
          />
        );
      })}
    </div>
  );
}
