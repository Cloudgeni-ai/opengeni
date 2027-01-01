import { antigravitySubscriptionRequestStorage } from "@opengeni/antigravity-subscription";
import {
  type CodexRequestContext,
  codexRequestStorage,
  type createResponsesTurn,
  withCodexRequestOverrides,
  withResponsesConversation,
} from "@opengeni/codex";
import type { Settings } from "@opengeni/config";
import {
  markOrganizationAnthropicApiKeyCreditRefused,
  readCodexCapacityRecovery,
  restoreOrganizationAnthropicApiKeyAfterCreditRecheck,
} from "@opengeni/db";
import {
  REMOTE_COMPACTION_V2_BETA_FEATURE,
  REMOTE_COMPACTION_V2_IMPLEMENTATION,
  withAnthropicApiKeyRefusals,
  withBedrockCaller,
  cursorSubscriptionRequestStorage,
  withClaudeUsageObserver,
} from "@opengeni/runtime";
import { xaiSubscriptionRequestStorage } from "@opengeni/xai-subscription";
import type { RunAgentTurnInput, TurnActivityServices as ActivityServices } from "../../types";
import type { antigravityRequestContexts } from "../antigravity-core";
import type { ClaimTurnOk } from "../claim";
import type { cursorRequestContexts } from "../cursor-core";
import {
  type ClaudeCoreRequestAuthorization,
  claudeCoreRequestPreparer,
  claudeSubscriptionProviderIds,
} from "../claude-core";
import type { TurnStreamAttemptDeps } from "../stream-attempt/turn-stream";
import { type XaiCoreRequestAuthorization, xaiCoreTitleCustody } from "../xai-core";
import { sessionTitleCodexRequestContext } from "./codex";
import { sessionTitleXaiRequestContext } from "./xai";

/** Runs a model request with the credentials and connection of the turn's provider, for the turn itself, its session title and Codex's remote compaction. */
export function createProviderRequestLanes({
  input,
  db,
  observability,
  providerTurn,
  requestIdPrefix,
  turn,
  claudeCoreAuthorization,
  claudeCore,
  runSettings,
  codexContext,
  responsesTurn,
  antigravity,
  cursor,
  xaiCoreAuthorization,
}: {
  input: RunAgentTurnInput;
  db: ActivityServices["db"];
  observability: ActivityServices["observability"];
  providerTurn: TurnStreamAttemptDeps["providerTurn"];
  requestIdPrefix: string;
  turn: ClaimTurnOk["turn"];
  claudeCoreAuthorization: ClaudeCoreRequestAuthorization | null;
  claudeCore: TurnStreamAttemptDeps["providerTurn"]["claudeSubscriptionCore"] | null;
  runSettings: Settings;
  codexContext: CodexRequestContext | null;
  responsesTurn: ReturnType<typeof createResponsesTurn>;
  antigravity: ReturnType<typeof antigravityRequestContexts> | null;
  cursor: ReturnType<typeof cursorRequestContexts> | null;
  xaiCoreAuthorization: XaiCoreRequestAuthorization | null;
}) {
  // A core-placed Claude turn: every physical request carries the core
  // bearer and the custody of its lane (the agent's, or the session
  // title's). Any other turn sends no Claude subscription request.
  const claudeProviderIds = claudeSubscriptionProviderIds(runSettings);
  let claudeModelRequestSequence = 0;
  let claudeTitleRequestSequence = 0;
  const withClaudeCoreLane =
    (lane: "requests" | "titleRequests") =>
    <T>(fn: () => Promise<T>): Promise<T> => {
      const custody = claudeCore?.[lane];
      if (!claudeCoreAuthorization || !custody)
        throw new Error("Claude core request custody was not initialized");
      return withClaudeUsageObserver(
        () => undefined,
        fn,
        claudeCoreRequestPreparer({
          authorization: claudeCoreAuthorization,
          lane: custody,
          mainLane: lane === "requests",
          nextRequestId: () =>
            lane === "requests"
              ? `${requestIdPrefix}:claude:${++claudeModelRequestSequence}`
              : `${requestIdPrefix}:claude:title:${++claudeTitleRequestSequence}`,
          providerIds: claudeProviderIds,
          observe: claudeCoreAuthorization.observeResponse,
        }),
      );
    };
  // The organization's pooled Anthropic API keys: one Anthropic
  // refuses for lack of credits is recorded, so later turns skip it.
  // Recording never holds up or fails the turn.
  const creditRecheckStartedAt = readCodexCapacityRecovery(turn.metadata).apiKeyRecheck
    ? new Date()
    : null;
  const restoredAnthropicKeys = new Set<string>();
  const recordAnthropicCreditRecheck = creditRecheckStartedAt
    ? (providerId: string, keyId: string) => {
        if (providerId !== "organization-anthropic" || restoredAnthropicKeys.has(keyId)) return;
        restoredAnthropicKeys.add(keyId);
        void restoreOrganizationAnthropicApiKeyAfterCreditRecheck(db, {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          keyId,
          checkedAfter: creditRecheckStartedAt,
        }).catch(() =>
          observability.warn(
            "Could not restore an Anthropic API key after a successful credit recheck",
          ),
        );
      }
    : undefined;
  const recordAnthropicApiKeyRefusal = (providerId: string, keyId: string) => {
    if (providerId !== "organization-anthropic") return;
    void markOrganizationAnthropicApiKeyCreditRefused(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      keyId,
      ...(creditRecheckStartedAt ? { recheck: true } : {}),
    }).catch((error: unknown) =>
      observability.warn("Could not record an Anthropic API key out of credits", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  };
  // Amazon Bedrock bills the person who started the turn when the
  // deployment configured per-user attribution (docs/amazon-bedrock.md).
  const withClaudeUsage = <T>(fn: () => Promise<T>): Promise<T> =>
    withBedrockCaller(turn.initiatingHumanSubjectId, () =>
      withAnthropicApiKeyRefusals(
        recordAnthropicApiKeyRefusal,
        () => (claudeCore ? withClaudeCoreLane("requests")(fn) : fn()),
        recordAnthropicCreditRecheck,
      ),
    );
  const withClaudeTitleUsage = <T>(fn: () => Promise<T>): Promise<T> =>
    withBedrockCaller(turn.initiatingHumanSubjectId, () =>
      withAnthropicApiKeyRefusals(recordAnthropicApiKeyRefusal, () =>
        claudeCore ? withClaudeCoreLane("titleRequests")(fn) : fn(),
      ),
    );
  const withCodex = <T>(fn: () => Promise<T>): Promise<T> =>
    codexContext ? codexRequestStorage.run(codexContext, fn) : fn();
  // The turn's model requests belong to this session's conversation,
  // so OpenAI/Azure Responses requests can share one WebSocket
  // connection and continue the previous response on it.
  const withProviderRequestContext = <T>(fn: () => Promise<T>): Promise<T> =>
    withResponsesConversation(responsesTurn, () =>
      withClaudeUsage(() =>
        providerTurn.xaiRequestContext
          ? xaiSubscriptionRequestStorage.run(providerTurn.xaiRequestContext, fn)
          : antigravity
            ? antigravitySubscriptionRequestStorage.run(antigravity.main, fn)
            : cursor
              ? cursorSubscriptionRequestStorage.run(cursor.main, fn)
              : withCodex(fn),
      ),
    );
  let codexSessionTitleRequestSequence = 0;
  let xaiSessionTitleRequestSequence = 0;
  const codexSessionTitleContext = codexContext
    ? sessionTitleCodexRequestContext(
        codexContext,
        () => `${requestIdPrefix}:title:${++codexSessionTitleRequestSequence}`,
        providerTurn.codexSubscriptionCore?.titleRequests,
      )
    : null;
  const xaiSessionTitleContext = providerTurn.xaiRequestContext
    ? sessionTitleXaiRequestContext(
        providerTurn.xaiRequestContext,
        () => `${requestIdPrefix}:xai:title:${++xaiSessionTitleRequestSequence}`,
        xaiCoreTitleCustody(providerTurn.xaiSubscriptionCore, xaiCoreAuthorization),
      )
    : null;
  const withSessionTitleProviderRequestContext = <T>(fn: () => Promise<T>): Promise<T> =>
    withResponsesConversation(undefined, () =>
      withClaudeTitleUsage(() =>
        xaiSessionTitleContext
          ? xaiSubscriptionRequestStorage.run(xaiSessionTitleContext, fn)
          : codexSessionTitleContext
            ? codexRequestStorage.run(codexSessionTitleContext, fn)
            : antigravity
              ? antigravitySubscriptionRequestStorage.run(antigravity.title, fn)
              : cursor
                ? cursorSubscriptionRequestStorage.run(cursor.title, fn)
                : fn(),
      ),
    );
  const withCodexRemoteCompaction = <T>(fn: () => Promise<T>): Promise<T> =>
    withClaudeUsage(() =>
      withCodex(() =>
        withCodexRequestOverrides(
          {
            betaFeatures: [REMOTE_COMPACTION_V2_BETA_FEATURE],
            turnMetadata: {
              request_kind: "compaction",
              compaction: {
                implementation: REMOTE_COMPACTION_V2_IMPLEMENTATION,
                strategy: "memento",
              },
            },
          },
          fn,
        ),
      ),
    );
  return {
    withProviderRequestContext,
    withSessionTitleProviderRequestContext,
    withCodexRemoteCompaction,
  };
}
