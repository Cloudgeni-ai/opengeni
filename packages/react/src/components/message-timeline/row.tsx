import type { ReactNode } from "react";
import type {
  AgentMessageItem,
  AuthNeededItem,
  TimelineItem,
  UserMessageItem,
  VideoArtifactPlaybackLoader,
} from "../../timeline";
import { isAgentWorkHumanInput } from "../../timeline/agent-work-human-input";
import { TurnStepsAction } from "../../timeline/turn-steps";
import { type AuthNeededRecoveryHandler, AuthNeededRow } from "../auth-needed-row";
import { AgentMessageRow, UserMessageRow } from "./message-rows";
import { AgentWorkHumanInputRow, HumanInputConversationRow } from "./request-rows";
import {
  CompactionRow,
  GoalRow,
  MachineInputBatchRow,
  NoticeRow,
  SessionStatusRow,
  WorkerCompletionRow,
} from "./status-rows";

/* --- single rows ------------------------------------------------------------ */

/**
 * Render one non-activity timeline item (chat message, status divider, goal
 * landmark, notice). Exported so the component demo draws the EXACT same rows as
 * the live app — no forked bubble/goal markup.
 */
export function TimelineRow({
  item,
  renderMessageActions,
  renderMessageText,
  onReconnect,
  renderAuthNeeded,
  resolveProviderLogo,
  onOpenSession,
  loadVideoArtifactPlayback,
}: {
  item: TimelineItem;
  renderMessageActions?: ((item: AgentMessageItem | UserMessageItem) => ReactNode) | undefined;
  renderMessageText?:
    | ((text: string, item: AgentMessageItem | UserMessageItem) => ReactNode)
    | undefined;
  onReconnect?: AuthNeededRecoveryHandler | undefined;
  /** Host-owned inline connection setup. Return undefined to use the default recovery card. */
  renderAuthNeeded?: ((item: AuthNeededItem) => ReactNode | undefined) | undefined;
  resolveProviderLogo?: ((providerDomain: string) => string | null | undefined) | undefined;
  onOpenSession?: ((sessionId: string) => void) | undefined;
  loadVideoArtifactPlayback?: VideoArtifactPlaybackLoader | undefined;
}) {
  switch (item.kind) {
    case "user-message":
      return (
        <UserMessageRow
          item={item}
          renderMessageActions={renderMessageActions}
          renderMessageText={renderMessageText}
        />
      );
    case "human-input":
      return isAgentWorkHumanInput(item) ? (
        <AgentWorkHumanInputRow item={item} />
      ) : (
        <HumanInputConversationRow item={item} />
      );
    case "agent-message":
      return (
        <AgentMessageRow
          item={item}
          renderMessageActions={renderMessageActions}
          renderMessageText={renderMessageText}
        />
      );
    case "worker-completion":
      return <WorkerCompletionRow item={item} onOpenSession={onOpenSession} />;
    case "session-status":
      return <SessionStatusRow item={item} />;
    case "goal":
      return <GoalRow item={item} />;
    case "machine-input-batch":
      return (
        <MachineInputBatchRow
          item={item}
          onOpenSession={onOpenSession}
          loadVideoArtifactPlayback={loadVideoArtifactPlayback}
        />
      );
    case "notice":
      return <NoticeRow item={item} onOpenSession={onOpenSession} />;
    case "context-compaction":
      return <CompactionRow item={item} />;
    case "turn-steps":
      return <TurnStepsAction steps={item} />;
    case "auth-needed":
      return (
        renderAuthNeeded?.(item) ?? (
          <AuthNeededRow
            item={item}
            onReconnect={onReconnect}
            resolveProviderLogo={resolveProviderLogo}
          />
        )
      );
    default:
      return null;
  }
}
