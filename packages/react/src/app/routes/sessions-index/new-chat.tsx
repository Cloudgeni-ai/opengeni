import { useWindowBarTitle } from "../../../ui/window-bar-title";
import { useAppContext } from "../../app-context";
import { useAppApi } from "../../lib/app-api";
import { useAppHost } from "../../lib/app-host";
import type { ComposerLaunchSearch } from "../../lib/composer-launch";
import { usePage } from "../../lib/navigation";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import { useUiEventTarget } from "../../lib/ui-events";
import { useNewChatChoices } from "./new-chat-choices";
import { useNewChatContext } from "./new-chat-context";
import { useNewChatDraft } from "./new-chat-draft";
import { useNewChatLaunch } from "./new-chat-launch";
import { useNewChatParts } from "./new-chat-parts";
import { useNewChatReadiness } from "./new-chat-readiness";
import { useNewChatResources } from "./new-chat-resources";
import { useNewChatSubmit } from "./new-chat-submit";
import { NewChatView } from "./new-chat-view";

export function SessionsIndexRouteContent({
  workspaceId,
  launch,
}: {
  workspaceId: string;
  launch: ComposerLaunchSearch;
}) {
  const uiEvents = useUiEventTarget("window");
  const context = useAppContext();
  const api = useAppApi();
  const page = usePage();
  // The macOS window bar names the page; the hero keeps its greeting.
  useWindowBarTitle("New session");
  const starters = useSessionUiFeature("starters");
  const hostStarters = useAppHost().starters;
  const addCredits = useSessionUiFeature("addCredits");
  const showPurchasePrompts = useShowPurchasePrompts();
  // Without the chat list, the new-chat page shows no other chats either: no
  // recent chats and no project picker that files the chat among them.
  const chatList = useSessionUiFeature("chatList");
  const setup = useNewChatContext({ workspaceId, launch, context });
  const placement = useNewChatResources({ setup, workspaceId, context });
  const choices = useNewChatChoices({ setup, placement, workspaceId, context });
  const draftState = useNewChatDraft({ setup, placement, choices, workspaceId, uiEvents, context });
  const readiness = useNewChatReadiness({
    setup,
    placement,
    choices,
    draftState,
    workspaceId,
    context,
    showPurchasePrompts,
  });
  const submission = useNewChatSubmit({
    setup,
    placement,
    choices,
    draftState,
    readiness,
    workspaceId,
    launch,
    context,
    api,
    page,
    showPurchasePrompts,
  });
  const launchLink = useNewChatLaunch({
    setup,
    choices,
    draftState,
    readiness,
    submission,
    workspaceId,
    launch,
    context,
    page,
  });
  const parts = useNewChatParts({
    setup,
    placement,
    choices,
    draftState,
    readiness,
    launchLink,
    workspaceId,
    context,
    starters,
    hostStarters,
    addCredits,
    showPurchasePrompts,
  });
  return (
    <NewChatView
      setup={setup}
      placement={placement}
      choices={choices}
      draftState={draftState}
      readiness={readiness}
      submission={submission}
      launchLink={launchLink}
      parts={parts}
      workspaceId={workspaceId}
      context={context}
      starters={starters}
      hostStarters={hostStarters}
      chatList={chatList}
    />
  );
}
