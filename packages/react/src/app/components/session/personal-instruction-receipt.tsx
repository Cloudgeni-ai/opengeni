import { useId, useState } from "react";
import { ChevronDownIcon, UserRoundIcon } from "lucide-react";
import { DecisionButton, DecisionMark, decisionCardClass } from "../../../components/decision-card";
import { cn } from "../../../lib/cn";

/*
 * The chat's receipt for a change the agent made to the person's own
 * instructions: what changed, and one action. An applied change offers Undo;
 * under Review first the change waits for Apply. Only the person whose
 * instructions they are sees the action.
 */

export type PersonalInstructionReceiptState =
  | "applied"
  | "pending"
  | "undone"
  | "dismissed"
  | "superseded";

export interface PersonalInstructionReceiptCardProps {
  state: PersonalInstructionReceiptState;
  /** The added or replacing text, as the agent wrote it; empty for a removal. */
  added: string;
  /** Text the change removed or replaced, when it edited an existing rule. */
  removed?: string | undefined;
  /** The person may act on it (their own instructions). */
  canAct: boolean;
  busy?: "undo" | "apply" | "dismiss" | null | undefined;
  error?: string | null | undefined;
  onUndo?: (() => void) | undefined;
  onApply?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
  onOpenInstructions?: (() => void) | undefined;
}

const barClass = "flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5";
const statusClass = "m-0 mt-0.5 flex min-w-0 items-center gap-1.5 text-og-xs text-og-fg-muted";
const compactButton = "w-auto shrink-0 px-3 @md/decision:min-h-8";

const STATUS: Record<PersonalInstructionReceiptState, string> = {
  applied: "Applies from your next message",
  pending: "Not applied until you apply it",
  undone: "Undone",
  dismissed: "Dismissed",
  superseded: "Changed again since",
};

export function PersonalInstructionReceiptCard({
  state,
  added,
  removed,
  canAct,
  busy = null,
  error,
  onUndo,
  onApply,
  onDismiss,
  onOpenInstructions,
}: PersonalInstructionReceiptCardProps) {
  const titleId = useId();
  const detailsId = useId();
  const [open, setOpen] = useState(false);
  const title =
    state === "pending" ? "Suggested for your instructions" : "Updated your instructions";
  const settled = state === "undone" || state === "dismissed" || state === "superseded";
  return (
    <article
      aria-labelledby={titleId}
      aria-busy={busy !== null}
      data-personal-instruction={state}
      className={cn(decisionCardClass, "my-3", (settled || !canAct) && "shadow-none")}
    >
      <div className={barClass}>
        <div className="flex min-w-0 flex-[1_1_14rem] items-center gap-3">
          <DecisionMark>
            <UserRoundIcon aria-hidden="true" />
          </DecisionMark>
          <div className="min-w-0 flex-1">
            <h3 id={titleId} className="m-0 text-og-sm font-semibold text-og-fg">
              <button
                type="button"
                aria-expanded={open}
                aria-controls={detailsId}
                onClick={() => setOpen((value) => !value)}
                className="inline-flex max-w-full items-center gap-1 rounded-og-sm text-left hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-og-accent/40"
              >
                <span className="truncate">{title}</span>
                <ChevronDownIcon
                  aria-hidden="true"
                  className={cn(
                    "size-3.5 shrink-0 text-og-fg-subtle transition-transform",
                    open && "rotate-180",
                  )}
                />
              </button>
            </h3>
            <p className={statusClass}>
              <span className="line-clamp-1 min-w-0">
                {added.trim() ? `“${added.trim()}”` : `Removed “${removed?.trim() ?? ""}”`} ·{" "}
                {error ?? STATUS[state]}
              </span>
            </p>
          </div>
        </div>
        {canAct && !settled ? (
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {state === "pending" ? (
              <>
                <DecisionButton
                  kind="quiet"
                  disabled={busy !== null}
                  busy={busy === "dismiss"}
                  className={compactButton}
                  onClick={onDismiss}
                >
                  Dismiss
                </DecisionButton>
                <DecisionButton
                  kind="primary"
                  disabled={busy !== null}
                  busy={busy === "apply"}
                  className={compactButton}
                  onClick={onApply}
                >
                  Apply
                </DecisionButton>
              </>
            ) : (
              <DecisionButton
                kind="secondary"
                disabled={busy !== null}
                busy={busy === "undo"}
                className={compactButton}
                onClick={onUndo}
              >
                Undo
              </DecisionButton>
            )}
          </div>
        ) : null}
      </div>
      <div
        id={detailsId}
        hidden={!open}
        className="space-y-2 border-t border-og-border px-3 py-3 text-og-sm leading-relaxed"
      >
        {open ? (
          <>
            {removed ? (
              <p className="m-0 text-og-fg-muted line-through decoration-og-fg-subtle">{removed}</p>
            ) : null}
            {added.trim() ? <p className="m-0 whitespace-pre-wrap text-og-fg">{added}</p> : null}
            {onOpenInstructions ? (
              <button
                type="button"
                onClick={onOpenInstructions}
                className="text-og-xs font-medium text-og-fg-muted underline-offset-2 hover:text-og-fg hover:underline"
              >
                Open your instructions
              </button>
            ) : null}
          </>
        ) : null}
      </div>
    </article>
  );
}
