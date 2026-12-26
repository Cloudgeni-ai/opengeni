// The middle and the buttons of a question or an approval in the stack: the
// same components as in its chat, so the two never say different things.
// Loaded when the stack holds one.
import type { DecisionCard, HumanInputQuestion } from "@opengeni/sdk";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";

import type { PendingApproval } from "../../../approvals";
import { ApprovalSurface } from "../../../components/approval-surface";
import { DecisionFrameProvider, type DecisionFrame } from "../../../components/decision-card";
import { HumanInputForm } from "../../../components/human-input-form";
import type { ToolReviewDetailsLoader } from "../../../components/tool-action-review";
import { accessAllowedSince, standingApprovalMove } from "../../../decision-card-open-request";
import {
  editedApprovalMove,
  questionMove,
  type OpenDecisionCardRequest,
  type RequestMove,
} from "../../../decision-card-requests";
import { useOpenGeniText } from "../../../messages";
import { useAppContext } from "../../app-context";
import { useNavigate } from "../../lib/navigation";
import { secretSaveTargets } from "../../lib/secrets-ui";
import { cn } from "../../lib/utils";
import { CARD_TITLE } from "./body";
import { decisionCardChat, useDecisionDeckHost } from "./host";
import { useMoreBelow } from "./more-below";
import { MoreBelowLine } from "./more-below-line";

/** Too short for more than the buttons under what is asked; counted in the browser's text size. */
const SHORT_WINDOW = "(max-height: 46.24rem)";
const shortWindow = () =>
  typeof window.matchMedia === "function" ? window.matchMedia(SHORT_WINDOW) : null;
const useShortWindow = () =>
  useSyncExternalStore(
    useCallback((changed) => {
      const list = shortWindow();
      list?.addEventListener?.("change", changed);
      return () => list?.removeEventListener?.("change", changed);
    }, []),
    () => shortWindow()?.matches ?? false,
    () => false,
  );

const frame = (wide: boolean, short: boolean): DecisionFrame => {
  const pad = wide ? "px-7" : "px-5";
  return {
    standingScrolls: short,
    surface: cn(
      // `relative`: the visually hidden radios scroll with their rows. Placed against the card
      // instead, the browser scrolls the card itself to the one that takes the focus.
      "@container/decision relative box-border min-h-0 w-full min-w-0 flex-1 overflow-y-auto overscroll-contain text-og-fg group-data-below/page:overflow-y-hidden",
      // The rest of the distance to the chat's name stands above the line there.
      "[&>header]:pt-[5px]",
      // The card's own sizes: 15 px to read, 13 px for labels.
      "[--og-font-size-sm:15px] [--og-line-height-sm:22px] [--og-font-size-xs:13px] [--og-line-height-xs:18px]",
    ),
    pad,
    title: cn("m-0 outline-hidden", CARD_TITLE),
    // The card's own panel (later, or a few words) takes the place of these buttons.
    footer: cn(
      "sticky bottom-0 z-[1] mt-auto shrink-0 border-t border-transparent bg-og-surface-1 pt-3 pb-1.5 transition-colors duration-[120ms]",
      // At 150% a browser can place it a third of a pixel too high, and a dark line shows below.
      "shadow-[0_1px_0_0_var(--og-color-surface-1)]",
      "group-data-[more=true]/request:border-og-border group-data-[panel=true]/card:hidden",
      // In line with the card's own buttons below them.
      wide ? pad : "px-4",
      // Words above the buttons begin where the text above them does.
      !wide && "[&_[data-og-review-notice]]:px-1 [&_[data-og-review-standing]]:px-1",
    ),
    button: cn(
      "h-auto min-w-0 rounded-[12px] px-4 py-2 text-[15px] leading-5 whitespace-normal active:scale-[0.985] @md/decision:w-full",
      wide
        ? "min-h-11 @md/decision:min-h-11"
        : "min-h-12 @md/decision:min-h-12 pointer-coarse:min-h-12",
    ),
  };
};

export type RequestBodyProps = {
  card: DecisionCard;
  open: OpenDecisionCardRequest;
  /** Resolves once its chat has the answer; rejects when it doesn't count. */
  onMove: (move: RequestMove) => Promise<void>;
};

export default function RequestBody(props: RequestBodyProps) {
  const { wide } = useDecisionDeckHost();
  const short = useShortWindow();
  const around = useRef<HTMLDivElement>(null);
  const { card } = props;
  const { above, foot, line, more, onMore } = useMoreBelow(
    useCallback(
      () =>
        around.current?.querySelector("[data-human-input-request], [data-og-tool-review]") ?? null,
      [],
    ),
    { version: `${card.id}:${card.revision}`, within: around },
  );
  return (
    <DecisionFrameProvider value={useMemo(() => frame(wide, short), [short, wide])}>
      <div
        ref={around}
        data-more={more && !line ? "true" : undefined}
        className={cn(
          "group/request relative flex min-h-0 flex-1 flex-col border-t transition-colors duration-[120ms]",
          // What is gone above ends at a line, as it does at the buttons below.
          above ? "border-og-border" : "border-transparent",
        )}
      >
        {props.open.kind === "question" ? (
          <Question {...props} request={props.open.request} />
        ) : (
          <Approval {...props} open={props.open} />
        )}
        {line ? <MoreBelowLine over={foot} onPress={onMore} /> : null}
      </div>
    </DecisionFrameProvider>
  );
}

function Question({
  card,
  onMove,
  request,
}: RequestBodyProps & {
  request: Extract<OpenDecisionCardRequest, { kind: "question" }>["request"];
}) {
  const t = useOpenGeniText();
  const { accessContext, client } = useAppContext();
  const { workspaceId } = card;
  const loadSkillReview = useCallback(
    (skill: NonNullable<HumanInputQuestion["skillReview"]>) =>
      client.readWorkspaceSkill(workspaceId, skill.skillId, skill.revisionId),
    [client, workspaceId],
  );
  return (
    <HumanInputForm
      request={request}
      // The card may be waiting underneath; focus stays where the person is.
      autoFocus={false}
      decisionButtons
      loadSkillReview={loadSkillReview}
      allowedSaveTo={secretSaveTargets(accessContext, workspaceId)}
      onSubmit={(response) => onMove(questionMove(request, response, t))}
    />
  );
}

function Approval({
  card,
  onMove,
  open,
}: RequestBodyProps & { open: Extract<OpenDecisionCardRequest, { kind: "approval" }> }) {
  const { approval } = open;
  const { accessGiven } = useDecisionDeckHost();
  const t = useOpenGeniText();
  const navigate = useNavigate();
  const { client } = useAppContext();
  const { sessionId, workspaceId } = card;
  const loadReview = useCallback(
    (asked: PendingApproval) => client.getToolActionReview(workspaceId, sessionId, asked.id),
    [client, sessionId, workspaceId],
  );
  const loadDetails = useCallback<ToolReviewDetailsLoader>(
    (review, path, offset) =>
      client.getToolReviewDetails(workspaceId, sessionId, review.id, {
        actionDigest: review.actionDigest,
        path,
        offset,
      }),
    [client, sessionId, workspaceId],
  );
  const approvals = useMemo(() => [approval], [approval]);
  /** The button as it was pressed: "Send email" says more than "Approved". */
  const pressed = useRef<string | null>(null);
  const said = (otherwise: string) => pressed.current || otherwise;
  return (
    <div
      className="contents"
      onClickCapture={(event) => {
        const button = (event.target as Element).closest("button");
        pressed.current = button?.textContent?.trim() ?? null;
      }}
    >
      <ApprovalSurface
        approvals={approvals}
        // What became of their own version of an email is told above the card.
        unsentEditsScope={sessionId}
        showUnsentEdits={false}
        loadReview={loadReview}
        loadDetails={loadDetails}
        onApprove={(_approval, answer) =>
          onMove({
            kind: "approval",
            decision: "approve",
            answer,
            said: said(t("decisionCards.approved")),
          })
        }
        onApproveEdited={(asked, edits) =>
          onMove(editedApprovalMove(asked.id, edits, said(t("decisionCards.approved")), t))
        }
        onReject={() =>
          onMove({ kind: "approval", decision: "reject", said: said(t("decisionCards.declined")) })
        }
        // One press, never a swipe or a key, and undone together with the approval.
        standingApproval={
          accessGiven(card)
            ? undefined
            : standingApprovalMove(open, onMove, "the shield in the chat")
        }
        accessAllowedIn="chat"
        // Asking the account's provider for more is the chat's to do, unless it
        // was allowed since this card was read, as in another tab.
        onAllowAccess={async () => {
          if (await accessAllowedSince(client, card, approval.id)) return true;
          await navigate(decisionCardChat(card));
          return false;
        }}
      />
    </div>
  );
}
