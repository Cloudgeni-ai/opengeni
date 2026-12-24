// How much waiting costs the person, as a number with a fixed meaning. It is
// the whole order of the stack. The person can change it, and theirs wins.
import type { DecisionCard } from "@opengeni/sdk";
import { ChevronDownIcon } from "lucide-react";

import {
  DECISION_CARD_PRIORITIES,
  decisionCardPriority,
  decisionCardPriorityWords,
} from "../../../decision-cards-model";
import { useOpenGeniText } from "../../../messages";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { useDecisionDeckHost } from "./host";

export function DecisionCardPriorityMenu({ card }: { card: DecisionCard }) {
  const t = useOpenGeniText();
  const { onPriority } = useDecisionDeckHost();
  const priority = decisionCardPriority(card);
  const words = decisionCardPriorityWords(priority, t);
  // The agent went on already: nothing waits.
  if (card.state === "assumed") return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={t("decisionCards.priorityIs", { priority: words })}
        className="relative -mr-2 flex min-h-9 shrink-0 cursor-pointer items-center gap-1 rounded-[10px] px-2 text-[13px] leading-5 text-og-fg-muted transition-colors duration-[120ms] after:absolute after:inset-x-0 after:-inset-y-1 hover:bg-og-hover hover:text-og-fg data-[state=open]:bg-og-hover data-[state=open]:text-og-fg"
      >
        {words}
        <ChevronDownIcon aria-hidden="true" className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        {card.priorityReason ? (
          // Another chat's agent moved it; they agreed that it may, and see why.
          <DropdownMenuLabel className="text-[13px] leading-[18px] font-normal break-words whitespace-normal text-og-fg-muted">
            {t("decisionCards.priorityBecause", { because: card.priorityReason.because })}
          </DropdownMenuLabel>
        ) : null}
        <DropdownMenuRadioGroup
          value={String(priority)}
          onValueChange={(value) => {
            const picked = DECISION_CARD_PRIORITIES.find((each) => String(each) === value);
            if (picked) onPriority(card, picked);
          }}
        >
          {DECISION_CARD_PRIORITIES.map((each) => (
            <DropdownMenuRadioItem
              key={each}
              value={String(each)}
              className="min-h-10 pointer-coarse:min-h-11"
            >
              <span className="flex-1">{decisionCardPriorityWords(each, t)}</span>
              <span className="text-og-fg-muted tabular-nums">{each}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
