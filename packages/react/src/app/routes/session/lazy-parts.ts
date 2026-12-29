import { lazy } from "react";
import type { SessionSearchRoute } from "../../lib/session-search-route";

/** The dock tab for the chat's pull request. */
export const PULL_REQUEST_TAB = "pull-request";

export const InlineChatArtifact = lazy(() =>
  import("../../components/artifacts/retained-file-preview").then((module) => ({
    default: module.InlineChatArtifact,
  })),
);

export const ChatInteractiveBlock = lazy(() =>
  import("../../components/artifacts/chat-interactive-block").then((module) => ({
    default: module.ChatInteractiveBlock,
  })),
);

export const HumanInputSurface = lazy(() => import("../../components/session/human-input"));

export const DescendantRequests = lazy(
  () => import("../../components/session/descendant-requests"),
);

export const SessionSkillReviews = lazy(() =>
  import("../../components/session/session-skill-reviews").then((module) => ({
    default: module.SessionSkillReviews,
  })),
);

export const SessionPersonalInstructions = lazy(() =>
  import("../../components/session/session-personal-instructions").then((module) => ({
    default: module.SessionPersonalInstructions,
  })),
);

// A ready-made agent's setup chat ends in a review that turns it on (docs/agents.md).
export const AgentSetupReview = lazy(() => import("../../components/agents/agent-setup-review"));

export const SessionCommands = lazy(() =>
  import("../../../session-ui").then((module) => ({ default: module.SessionCommands })),
);

export const SessionCapabilityCard = lazy(async () => ({
  default: (await import("../../components/capabilities/session-capability-card"))
    .SessionCapabilityCard,
}));

export const NativeConnectSetup = lazy(() =>
  import("../../components/capabilities/native-connect-setup").then((module) => ({
    default: module.NativeConnectSetup,
  })),
);

export const MessageForkDialog = lazy(() =>
  import("../../components/session/session-tenancy-control").then((module) => ({
    default: module.SessionTenancyRouteControl,
  })),
);

export const MessageActions = lazy(() => import("../../components/session/message-actions"));

export const ConversationFind = lazy(() => import("../../components/session/conversation-find"));

export const EMPTY_SEARCH_TARGET: SessionSearchRoute = {};

export const SubagentTree = lazy(() =>
  import("../../components/session/subagents").then((module) => ({ default: module.SubagentTree })),
);

export const LazyFailedSessionBanner = lazy(() =>
  import("../../components/session/failed-session-banner").then((module) => ({
    default: module.FailedSessionBanner,
  })),
);

// Only a chat refused for a missing card shows them (Add a card at the
// refused step, and what continues the chat once the card is verified), so
// they stay out of the direct session bundle.
export const LazySessionCardRequiredRow = lazy(() =>
  import("../../components/session/session-card-required-row").then((module) => ({
    default: module.SessionCardRequiredRow,
  })),
);

export const LazySessionCardContinue = lazy(() =>
  import("../../components/session/session-card-required-row").then((module) => ({
    default: module.SessionCardContinue,
  })),
);

// Only a refused Send shows it, so it stays out of the direct session bundle.
export const LazyCreditRefusalNotice = lazy(() =>
  import("../../components/credits/credit-refusal-notice").then((module) => ({
    default: module.CreditRefusalNotice,
  })),
);

// Add credits from the chat opens checkout here; paying returns to this chat.
export const LazyCreditTopupPrompt = lazy(() =>
  import("../../components/credit-required-prompt").then((module) => ({
    default: module.CreditRequiredPrompt,
  })),
);

export const LazyAgentConfigurationPanel = lazy(() =>
  import("../../components/session/agent-configuration-panel").then(
    ({ AgentConfigurationPanel }) => ({
      default: AgentConfigurationPanel,
    }),
  ),
);

export const LazyChatDetailsPanel = lazy(() =>
  import("../../components/session/chat-details-panel").then(({ ChatDetailsPanel }) => ({
    default: ChatDetailsPanel,
  })),
);

export const LazySessionInspector = lazy(() =>
  import("../../components/session/inspector").then(({ SessionInspector }) => ({
    default: SessionInspector,
  })),
);

export const LazySessionEditableArtifactsWorkspace = lazy(() =>
  import("../../components/session/editable-artifacts-workspace").then(
    ({ SessionEditableArtifactsWorkspace }) => ({
      default: SessionEditableArtifactsWorkspace,
    }),
  ),
);

export const LazyCodexRealtimeControl = lazy(() =>
  import("../../../realtime").then(({ SessionRealtimeControl }) => ({
    default: SessionRealtimeControl,
  })),
);

export const LazySessionRouteAuxiliary = lazy(
  () => import("../../components/session/session-tenancy-control"),
);
