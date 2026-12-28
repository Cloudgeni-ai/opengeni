import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { retainedImageId } from "../../../components/markdown";
import { useSessionSecrets } from "../../../hooks/use-vaults";
import type { AgentMessageItem, UserMessageItem } from "../../../session";
import { loadSessionFeedback, turnRatingsFromFeedback } from "../../../session-feedback-model";
import type { TimelineSearchTarget } from "../../../session-ui";
import type { AppContextValue } from "../../app-context";
import { MarkdownText } from "../../components/markdown";
import { UserMessageBody } from "../../components/session/banners";
import { HumanInputDelegationRecord } from "../../components/session/human-input-delegation-record";
import { useMessageSenderRenderer } from "../../components/session/message-senders";
import { FORK_CURRENT_CHAT_EVENT } from "../../lib/actions/events";
import { hasWorkspacePermission } from "../../lib/permissions";
import { useUiEventTarget } from "../../lib/ui-events";
import { ChatInteractiveBlock, InlineChatArtifact, MessageActions } from "./lazy-parts";
import type { SessionChatPaneProps } from "./pane-search";
import type { PaneUsage } from "./pane-usage";

const NO_RATINGS: Record<string, "positive" | "negative"> = {};

/** What each message in the timeline offers: fork, rating, images, links and artifacts. */
export function usePaneMessageRendering({
  usage,
  props,
  context,
}: {
  usage: PaneUsage;
  props: SessionChatPaneProps;
  context: AppContextValue;
}) {
  const { workspacePermissions } = usage;

  // The chat's Secrets row: hidden when its agent can't use secrets.
  const sessionSecrets = useSessionSecrets(props.session.id, {
    enabled: workspacePermissions.includes("secrets:list"),
  });
  const secretsView = sessionSecrets.secrets;
  const renderMessageSender = useMessageSenderRenderer(
    context.client,
    props.session.workspaceId,
    context.accessContext.subjectId,
  );
  const commandContext = useMemo(
    () => ({
      client: context.client,
      workspaceId: props.session.workspaceId,
      sessionId: props.session.id,
      status: props.session.status,
      permissions: workspacePermissions,
    }),
    [
      context.client,
      props.session.workspaceId,
      props.session.id,
      props.session.status,
      workspacePermissions,
    ],
  );

  const [forkEventId, setForkEventId] = useState<string | null>(null);
  const [turnRatings, setTurnRatings] = useState(NO_RATINGS);
  const mayRate = hasWorkspacePermission(
    context.accessContext,
    props.session.workspaceId,
    "sessions:create",
  );
  useEffect(() => {
    setTurnRatings(NO_RATINGS);
    setForkEventId(null);
    if (!mayRate) return;
    return loadSessionFeedback(
      context.client,
      props.session.workspaceId,
      props.session.id,
      ({ feedback }) => {
        const ratings = turnRatingsFromFeedback(feedback);
        setTurnRatings((saved) => ({ ...ratings, ...saved }));
      },
    );
  }, [
    context.client,
    props.session.workspaceId,
    props.session.id,
    mayRate,
    context.accessContext.subjectId,
  ]);
  const mayForkMessage =
    context.clientConfig.auth.mode === "managedSession" &&
    context.authSession !== null &&
    Boolean(props.session.tenancy) &&
    mayRate;
  // "Fork chat" from the ⌘K menu or the desktop menu bar forks from the latest
  // message, as the fork button under that message does.
  const forkRequests = useUiEventTarget("document");
  const eventsRef = useRef(props.events);
  eventsRef.current = props.events;
  useEffect(() => {
    if (!mayForkMessage) return;
    const fork = () => {
      const events = eventsRef.current;
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]!;
        if (event.type === "agent.message.completed" || event.type === "user.message") {
          setForkEventId(event.id);
          return;
        }
      }
    };
    forkRequests.addEventListener(FORK_CURRENT_CHAT_EVENT, fork);
    return () => forkRequests.removeEventListener(FORK_CURRENT_CHAT_EVENT, fork);
  }, [forkRequests, mayForkMessage]);
  const onMessageRated = useCallback((turnId: string, sentiment: "positive" | "negative") => {
    setTurnRatings((saved) => ({ ...saved, [turnId]: sentiment }));
  }, []);
  const renderMessageActions = useCallback(
    (item: AgentMessageItem | UserMessageItem) => (
      <Suspense fallback={null}>
        <MessageActions
          item={item}
          client={context.client}
          workspaceId={props.session.workspaceId}
          sessionId={props.session.id}
          mayRate={mayRate}
          mayFork={mayForkMessage}
          savedSentiment={
            item.kind === "agent-message" && item.turnId ? (turnRatings[item.turnId] ?? null) : null
          }
          onRated={onMessageRated}
          onFork={setForkEventId}
        />
      </Suspense>
    ),
    [
      context.client,
      props.session.workspaceId,
      props.session.id,
      mayRate,
      mayForkMessage,
      turnRatings,
      onMessageRated,
    ],
  );

  const renderImage = useCallback(
    (image: { src: string; alt: string }) => {
      const artifactId = retainedImageId(image.src);
      return artifactId ? (
        <Suspense fallback={<span role="status">Loading image…</span>}>
          <InlineChatArtifact
            key={props.session.workspaceId + ":" + artifactId}
            workspaceId={props.session.workspaceId}
            artifactId={artifactId}
            alt={image.alt}
          />
        </Suspense>
      ) : null;
    },
    [props.session.workspaceId],
  );
  const renderInteractiveBlock = useCallback(
    (block: { kind: "html" | "site"; content: string }) => (
      <Suspense fallback={<span role="status">Loading preview…</span>}>
        <ChatInteractiveBlock workspaceId={props.session.workspaceId} {...block} />
      </Suspense>
    ),
    [props.session.workspaceId],
  );
  const artifactHref = useCallback(
    (id: string) => `/workspaces/${props.session.workspaceId}/artifacts/files/${id}`,
    [props.session.workspaceId],
  );

  const renderMessageText = useCallback(
    (
      text: string,
      item: AgentMessageItem | UserMessageItem,
      renderContext: { searchTarget: TimelineSearchTarget | null },
    ) => {
      if (item.kind === "user-message") {
        if (item.humanInputDelegation) {
          return (
            <HumanInputDelegationRecord
              client={context.client}
              workspaceId={props.session.workspaceId}
              item={{ ...item, humanInputDelegation: item.humanInputDelegation }}
              viewerSubjectId={context.accessContext.subjectId}
            />
          );
        }
        return <UserMessageBody item={item} searchTarget={renderContext.searchTarget} />;
      }
      return (
        <div data-testid="assistant-markdown">
          <MarkdownText
            artifactHref={artifactHref}
            text={text}
            searchTarget={renderContext.searchTarget}
            softLineBreaks
            streaming={item.kind === "agent-message" && item.streaming}
            onSandboxFile={props.onOpenSandboxFile}
            renderInteractiveBlock={renderInteractiveBlock}
            renderImage={renderImage}
          />
        </div>
      );
    },
    [
      artifactHref,
      context.accessContext.subjectId,
      context.client,
      props.onOpenSandboxFile,
      props.session.workspaceId,
      renderInteractiveBlock,
      renderImage,
    ],
  );

  return {
    sessionSecrets,
    secretsView,
    renderMessageSender,
    commandContext,
    forkEventId,
    setForkEventId,
    renderMessageActions,
    renderMessageText,
  };
}

export type PaneMessageRendering = ReturnType<typeof usePaneMessageRendering>;
