// One workspace's cards or all of them: the menu that says which, and what a
// person is told of the ones they don't see.
import type { DecisionCard } from "@opengeni/sdk";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";

import {
  decisionCardPriority,
  decisionCardPriorityWords,
  type DecisionStackSnapshot,
} from "../../../decision-cards-model";
import { useOpenGeniText } from "../../../messages";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { cn } from "../../lib/utils";

export type WorkspaceName = (workspaceId: string) => string | null;

/** Which workspace's part of the Inbox is shown. */
export function InboxWorkspaceMenu(props: {
  /** The workspace shown alone; null for all of them. */
  only: string | null;
  workspaces: readonly {
    id: string;
    /** How much waits there; left out where the page doesn't count. */
    waiting?: number | undefined;
  }[];
  workspaceName: WorkspaceName;
  onPick: (workspaceId: string | null) => void;
  /** The side of the page it stands on. */
  align?: "start" | "end";
}) {
  const { only, workspaceName, workspaces } = props;
  const t = useOpenGeniText();
  const all = t("decisionCards.allWorkspaces");
  const shown = only === null ? all : workspaceName(only);
  const counted = workspaces.some((each) => each.waiting !== undefined);
  const items = [
    { id: "", name: all, waiting: workspaces.reduce((sum, each) => sum + (each.waiting ?? 0), 0) },
    ...workspaces.map(({ id, waiting }) => ({
      id,
      name: workspaceName(id) ?? t("decisionCards.workspace"),
      waiting,
    })),
  ];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={[t("decisionCards.workspace"), shown].filter(Boolean).join(": ")}
        className="flex h-11 min-w-0 shrink cursor-pointer items-center gap-1 rounded-[10px] px-2.5 text-[14px] leading-5 text-og-fg-muted transition-colors duration-[120ms] hover:bg-og-hover hover:text-og-fg data-[state=open]:bg-og-hover data-[state=open]:text-og-fg"
      >
        <span className="truncate">{shown ?? all}</span>
        <ChevronDownIcon aria-hidden="true" className="size-4 shrink-0" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={props.align ?? "end"}
        className="max-w-[min(20rem,calc(100vw-1.5rem))] min-w-56"
      >
        <DropdownMenuRadioGroup
          value={only ?? ""}
          onValueChange={(value) => props.onPick(value || null)}
        >
          {items.map((each) => (
            <DropdownMenuRadioItem
              key={each.id}
              value={each.id}
              className="min-h-10 pointer-coarse:min-h-11"
            >
              <span className="min-w-0 flex-1 truncate">{each.name}</span>
              {counted ? (
                <span className="text-og-fg-muted tabular-nums">{each.waiting ?? 0}</span>
              ) : null}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * How much waits in the workspaces left out, and which one to look at to see it:
 * the only one that has any, or all of them (null). Null when nothing does.
 */
export function waitingElsewhere(
  stack: Pick<DecisionStackSnapshot, "elsewhere" | "everywhere" | "only">,
  /** What else waits there that isn't a card. */
  beside: number,
): { count: number; workspaceId: string | null } | null {
  const count = stack.only === null ? 0 : stack.elsewhere + beside;
  if (count === 0) return null;
  const others = new Set(
    stack.everywhere.flatMap((card) => (card.workspaceId === stack.only ? [] : [card.workspaceId])),
  );
  return { count, workspaceId: beside === 0 && others.size === 1 ? [...others][0]! : null };
}

/** One quiet line about what waits in the workspaces left out; it leads there. */
export function ElsewhereLine(props: { words: string; onShow: () => void }) {
  return (
    <button
      type="button"
      onClick={props.onShow}
      className="flex min-h-9 w-full cursor-pointer items-center gap-1.5 rounded-[10px] px-2 text-left text-[13px] leading-5 text-og-fg-muted transition-colors duration-[120ms] hover:bg-og-hover hover:text-og-fg pointer-coarse:min-h-11"
    >
      <span className="min-w-0 flex-1 truncate tabular-nums">{props.words}</span>
      <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0" />
    </button>
  );
}

/** Something in a workspace left out that can't wait. It stays until it is answered. */
export function PressingElsewhere(props: {
  /** The most pressing first; at least one. */
  cards: readonly DecisionCard[];
  workspaceName: WorkspaceName;
  onShow: (card: DecisionCard) => void;
}) {
  const t = useOpenGeniText();
  const [card, ...others] = props.cards;
  if (!card) return null;
  const priority = decisionCardPriority(card);
  return (
    <button
      type="button"
      onClick={() => props.onShow(card)}
      className="flex min-h-12 w-full cursor-pointer items-center gap-2.5 rounded-[12px] border border-og-border bg-og-surface-1 px-3 py-1.5 text-left text-[14px] leading-[19px] text-og-fg transition-colors duration-[120ms] hover:bg-og-surface-2"
    >
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 text-[12px] leading-4 font-medium text-og-fg-muted">
          <span className={cn("shrink-0", priority === 5 && "text-og-danger")}>
            {decisionCardPriorityWords(priority, t)}
          </span>
          <span className="truncate whitespace-pre">
            {" · "}
            {props.workspaceName(card.workspaceId) ?? t("decisionCards.workspace")}
          </span>
          {others.length > 0 ? (
            <span className="shrink-0 whitespace-pre tabular-nums">
              {" · "}
              {t("decisionCards.countMore", { count: others.length })}
            </span>
          ) : null}
        </span>
        <span className="block truncate font-medium">{card.title}</span>
      </span>
      <span className="shrink-0 font-semibold">{t("decisionCards.open")}</span>
    </button>
  );
}
