// The middle and the buttons of a question or an approval in the stack: the
// same components as in its chat, so the two never say different things.
import {
  accessAllowedSince,
  editedApprovalMove,
  questionMove,
  standingApprovalMove,
  useOpenRequest,
  type OpenDecisionCardRequest,
  type RequestMove,
} from "@opengeni/react/decision-card-open-request";
import { useOpenGeniText } from "@opengeni/react/messages";
import { isActionableHumanInputRequest } from "@opengeni/react/timeline-model";
import type { DecisionCard } from "@opengeni/sdk";
import { useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { ActivityIndicator, ScrollView, Text, View } from "react-native";
import { CardButton } from "../timeline/card-button";
import { DecisionFrameProvider } from "../timeline/decision-frame";
import { ApprovalStrip } from "../timeline/decisions";
import { HumanInputCard, type QuestionDrafts } from "../timeline/decisions/question-card";
import { fontStyle, useNativeTimelineTheme } from "../timeline/theme";
import { DecisionCardText, DecisionCardTitle, useDecisionCardHost } from "./body";
import { InPlace } from "./in-place";

/** More forms than a person has begun at once; the oldest is forgotten. */
const KEPT_MAX = 20;
/** What was picked and typed, as long as the app runs and the same person is signed in. */
const kept = new WeakMap<object, QuestionDrafts>();

function draftsFor(client: object): QuestionDrafts {
  const known = kept.get(client);
  if (known) return known;
  const drafts = new Map<string, ReturnType<QuestionDrafts["read"]>>();
  const made: QuestionDrafts = {
    read: (requestId) => drafts.get(requestId),
    write: (requestId, now) => {
      drafts.delete(requestId);
      drafts.set(requestId, now);
      for (const old of drafts.keys()) {
        if (drafts.size <= KEPT_MAX) break;
        drafts.delete(old);
      }
    },
  };
  kept.set(client, made);
  return made;
}

export type DecisionCardRequestProps = {
  card: DecisionCard;
  /**
   * Resolves once its chat has the answer; rejects when it doesn't count. `false`
   * when the person chose not to go on after all: it then stays as it was.
   */
  onMove: (move: RequestMove) => Promise<void | false>;
  /** Taken back this many times: its form starts over, with what was typed. */
  attempt: number;
  /** The card shows something else where the request's own buttons are. */
  hidesActions: boolean;
  /** The card has just come up, and takes no press yet. */
  early: boolean;
  /** Its text scrolls: not while a drag has to bring up the card itself. */
  scrolls: boolean;
};

/** A question or an approval, as its own chat asks it. */
export function DecisionCardRequest(props: DecisionCardRequestProps) {
  const { card, early, hidesActions, onMove, scrolls } = props;
  const t = useOpenGeniText();
  const theme = useNativeTimelineTheme();
  const c = theme.colors;
  const { client, onStale } = useDecisionCardHost();
  const { request, retry } = useOpenRequest(client, card);
  // Its time ran out while it was on screen: the form would be empty.
  const over =
    request?.state === "open" &&
    request.open.kind === "question" &&
    !isActionableHumanInputRequest(request.open.request, Date.now());
  const state = over ? "gone" : (request?.state ?? "loading");
  useEffect(() => {
    if (state === "gone") onStale();
  }, [onStale, state]);
  /** The button as it was pressed: "Send email" says more than "Approved". */
  const pressed = useRef<string | null>(null);
  const onPressed = useCallback((label: string) => {
    pressed.current = label;
  }, []);
  if (request?.state === "open" && !over) {
    return (
      <DecisionFrameProvider
        early={early}
        hidesActions={hidesActions}
        scrolls={scrolls}
        onPressed={onPressed}
      >
        <Open
          key={props.attempt}
          card={card}
          open={request.open}
          onMove={onMove}
          said={(otherwise) => pressed.current ?? otherwise}
        />
      </DecisionFrameProvider>
    );
  }
  const words = { ...fontStyle(theme), fontSize: 15, lineHeight: 21, color: c["fg-muted"] };
  // The chat's own words take the place of these as soon as they are here.
  const around = (children: ReactNode) => (
    <ScrollView
      style={{ flex: 1 }}
      nestedScrollEnabled
      scrollEnabled={scrolls}
      alwaysBounceVertical={false}
      contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 6, paddingBottom: 20 }}
    >
      <InPlace style={{ alignItems: "flex-start", gap: 14 }}>
        <DecisionCardTitle>{card.title}</DecisionCardTitle>
        <DecisionCardText card={card} />
        {children}
      </InPlace>
    </ScrollView>
  );
  switch (state) {
    case "failed":
      return around(
        <>
          <Text accessibilityRole="alert" style={words}>
            {t("decisionCards.couldnTLoadRequest")}
          </Text>
          <CardButton label={t("decisionCards.tryAgain")} onPress={retry} />
        </>,
      );
    case "gone":
      return around(
        <Text accessibilityLiveRegion="polite" style={words}>
          {t("decisionCards.requestGone")}
        </Text>,
      );
    default:
      return around(<ActivityIndicator size="small" color={c["fg-muted"]} />);
  }
}

function Open(props: {
  card: DecisionCard;
  open: OpenDecisionCardRequest;
  onMove: (move: RequestMove) => Promise<void | false>;
  said: (otherwise: string) => string;
}) {
  const { card, onMove, open, said } = props;
  const t = useOpenGeniText();
  const { accessGiven, client, markdownFor, onOpenChat } = useDecisionCardHost();
  const { sessionId, workspaceId } = card;
  const loadReview = useCallback(
    (asked: { id: string }) => client.getToolActionReview(workspaceId, sessionId, asked.id),
    [client, sessionId, workspaceId],
  );
  const loadSkillReview = useMemo(
    () =>
      client.readWorkspaceSkill
        ? (skill: { skillId: string; revisionId: string }) =>
            client.readWorkspaceSkill!(workspaceId, skill.skillId, skill.revisionId)
        : undefined,
    [client, workspaceId],
  );
  const asked = useMemo(
    () => ({
      requests: open.kind === "question" ? [open.request] : [],
      approvals: open.kind === "approval" ? [open.approval] : [],
    }),
    [open],
  );
  return (
    <View style={{ flex: 1 }}>
      {open.kind === "question" ? (
        <HumanInputCard
          requests={asked.requests}
          renderMarkdown={markdownFor(card)}
          loadSkillReview={loadSkillReview}
          keep={draftsFor(client)}
          onSubmit={(_id, response) => onMove(questionMove(open.request, response, t))}
        />
      ) : (
        <ApprovalStrip
          approvals={asked.approvals}
          unsentEditsScope={sessionId}
          onApproveEdited={(id, edits) =>
            onMove(editedApprovalMove(id, edits, said(t("decisionCards.approved")), t))
          }
          loadReview={loadReview}
          // One press, never a swipe, and undone together with the approval.
          standingApproval={
            accessGiven(card) ? undefined : standingApprovalMove(open, onMove, "the chat's menu")
          }
          accessAllowedIn="chat"
          // Asking the account's provider for more is the chat's to do. The stack
          // stays behind that chat, so its card may still ask for what was allowed there.
          onAllowAccess={async () => {
            if (await accessAllowedSince(client, card, open.approval.id)) return true;
            onOpenChat(card);
            return false;
          }}
          onDecide={(_id, decision, answer) =>
            onMove({
              kind: "approval",
              decision,
              ...(answer ? { answer } : {}),
              said: said(
                t(decision === "approve" ? "decisionCards.approved" : "decisionCards.declined"),
              ),
            })
          }
        />
      )}
    </View>
  );
}
