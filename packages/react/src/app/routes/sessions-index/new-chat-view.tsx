import { CreditCardIcon } from "lucide-react";
import { type ReactNode, Suspense, createElement } from "react";
import { NewSessionRealtimeControl } from "../../../realtime";
import { LightboxProvider } from "../../../timeline";
import { Button } from "../../../ui/button";
import { Notice } from "../../../ui/notice";
import type { AppContextValue } from "../../app-context";
import { ConsoleComposer } from "../../components/Composer";
import { ComposerCapabilitiesChip } from "../../components/composer-capabilities-chip";
import { CreditRefusalNotice } from "../../components/credits/credit-refusal-notice";
import { NewChatLayout } from "../../components/new-chat-layout";
import { NewSessionDraftSyncNotice } from "../../components/new-session-draft-sync-notice";
import { NewSessionStarters } from "../../components/new-session-starters";
import { ChannelCreateDialog } from "../../components/rail/channel-create-dialog";
import { PANE_TITLE_CLASS, PaneTitleHeader } from "../../components/rail/pane-title-header";
import {
  SessionSecretsMenuBody,
  sessionSecretsSummary,
} from "../../components/secrets/session-secrets-panel";
import { ComposerPrivacyButton } from "../../components/session/composer-privacy-button";
import {
  RunsOnMenuBody,
  UsageLimitMenuBody,
} from "../../components/session/new-session-settings-menu";
import { SessionSetupStrip } from "../../components/session/new-session-setup-strip";
import { WorkspaceComposerPlus as ComposerMobilePlus } from "../../components/workspace-composer-plus";
import { capabilitySummary } from "../../lib/agent-capabilities";
import { AGENT_ONLY_ME_CHAT } from "../../lib/composer-agent";
import {
  ComposerSendBlockerNotice,
  NewSessionCreateFailureNotice,
  composerSendBlockerIsLoading,
  composerSendBlockerNotice,
} from "../../lib/composer-send-blocking";
import { modelUsesCredits } from "../../lib/model-policy";
import { hasAccountPermission, hasWorkspacePermission } from "../../lib/permissions";
import { sessionUsageLimitDraftSummary } from "../../lib/session-usage-limit";
import type { NewChatChoices } from "./new-chat-choices";
import { CreditTopupPrompt, EmptyCreditsNotice, type NewChatContext } from "./new-chat-context";
import type { NewChatDraft } from "./new-chat-draft";
import type { NewChatLaunch } from "./new-chat-launch";
import type { NewChatParts } from "./new-chat-parts";
import { NEW_SESSION_EXPLAINED_BLOCKERS, type NewChatReadiness } from "./new-chat-readiness";
import { type NewChatResources, PrivateWorkspaceNote } from "./new-chat-resources";
import type { NewChatSubmit } from "./new-chat-submit";
import { RecentSessions } from "./recent-sessions";
import { WorkspaceRepositoryMenuBody } from "./repository-picker";
import { ComputeTargetControl, SessionModelControl } from "./setup-controls";

/** The start page itself. */
export function NewChatView({
  setup,
  placement,
  choices,
  draftState,
  readiness,
  submission,
  launchLink,
  parts,
  workspaceId,
  context,
  starters,
  hostStarters,
  chatList,
}: {
  setup: NewChatContext;
  placement: NewChatResources;
  choices: NewChatChoices;
  draftState: NewChatDraft;
  readiness: NewChatReadiness;
  submission: NewChatSubmit;
  launchLink: NewChatLaunch;
  parts: NewChatParts;
  workspaceId: string;
  context: AppContextValue;
  starters: boolean;
  hostStarters:
    | readonly Readonly<{
        id: string;
        title: string;
        description?: string | undefined;
        prompt: string;
        icon?: ReactNode;
      }>[]
    | undefined;
  chatList: boolean;
}) {
  const {
    connectionAccounts,
    repositoryCatalogRefresh,
    githubAppConnect,
    workspace,
    defaultSandboxBackend,
    firstPartyToolOptions,
    navigate,
    modelCatalog,
    channelsQuery,
    selectedChannelId,
    selectionHistory,
    projectDialogOpen,
    setProjectDialogOpen,
    projectNameDraft,
    setProjectNameDraft,
    projectAudienceDraft,
    setProjectAudienceDraft,
    setMessage,
    creditTopupOpen,
    setCreditTopupOpen,
    recentChatsShown,
    setRecentChatsShown,
    draft,
    setDraft,
    personalWorkspace,
    capabilitiesOpenRequest,
    setCapabilitiesOpenRequest,
    composerAgentCapabilities,
  } = setup;
  const {
    simplifiedInterface,
    draftSecretsOn,
    canListSecrets,
    draftVaults,
    draftVaultPolicy,
    draftVaultRows,
    createVisibility,
    canCreatePrivateChat,
    projectAudienceOffered,
    selectableRigs,
    fixedResourceCatalogError,
    fleet,
    machines,
    runsOnChoices,
    personalMachineSelected,
    selectedPersonalResourceNames,
    personalResourceCatalogRefreshPending,
    refreshPersonalResourceCatalogs,
  } = placement;
  const {
    setModelProvided,
    connectorCustomizing,
    setConnectorCustomizing,
    followWorkspaceConnectors,
    changeConnectorSelection,
    submitting,
    usageLimitCapability,
    usageLimitDraft,
    setUsageLimitDraft,
    usageLimitSendBlocked,
    setCreateCreditRefusal,
    setCreateFailure,
    composerRegionRef,
    selectProject,
    setExplicitComputeDraft,
    createProject,
    composerAgent,
  } = choices;
  const { attachments, composerAttachments, newSessionDraft } = draftState;
  const {
    busy,
    selectedPolicyRow,
    ownSubscriptionNotice,
    ownSubscriptionNoticeView,
    starterSet,
    wording,
    refusedCreate,
    creditGap,
    createFailureMessage,
    chooseCoveredModel,
    newSessionPolicyError,
    codexConnected,
    sendBlocker,
    voiceSendBlocker,
    voiceSelection,
  } = readiness;
  const { submitNewSession } = submission;
  const { launchSkillCapabilityId, createComposer } = launchLink;
  const {
    accountsFailure,
    canTopUpCredits,
    noUsableCredit,
    openCreditTopup,
    setupDisabled,
    runsOnSetup,
    changeVisibility,
    visibilitySetup,
    agentChip,
    pendingFirstMessageView,
    AgentSuggestionsCards,
    agentSuggestions,
    holdHeading,
  } = parts;

  // The canvas parent is overflow-hidden, so this route owns its scrolling —
  // without it the page clips (recent sessions were unreachable below the fold).
  const newChatForm = (
    <NewChatLayout
      holdHeading={holdHeading}
      heading={
        <h1 className="text-balance text-2xl font-semibold tracking-tight sm:text-3xl">
          {wording.heading}
        </h1>
      }
      extras={
        (canTopUpCredits && workspace?.accountId) ||
        (starters && hostStarters && hostStarters.length > 0) ||
        agentSuggestions ? (
          <>
            {canTopUpCredits && workspace?.accountId ? (
              <>
                {noUsableCredit ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={openCreditTopup}
                  >
                    <CreditCardIcon className="size-4" />
                    Add credits
                  </Button>
                )}
                <Suspense fallback={null}>
                  <CreditTopupPrompt
                    purpose="topup"
                    refusalCode={
                      refusedCreate?.code === "byok_paid_credit_required"
                        ? "byok_paid_credit_required"
                        : null
                    }
                    open={creditTopupOpen}
                    workspaceId={workspaceId}
                    accountId={workspace.accountId}
                    canBuyCredits
                    onOpenChange={setCreditTopupOpen}
                    beforeLeave={newSessionDraft.flush}
                  />
                </Suspense>
              </>
            ) : null}
            {agentSuggestions && AgentSuggestionsCards ? (
              <AgentSuggestionsCards workspaceId={workspaceId} />
            ) : null}
            {/* Opengeni's own task suggestions are off Home: about 0.1% of chats started
              from one. A product that embeds Opengeni and supplies its own keeps them. */}
            {starters && hostStarters && hostStarters.length > 0 ? (
              <NewSessionStarters
                workspaceId={workspaceId}
                set={starterSet}
                hostStarters={hostStarters}
                fileUploads={context.clientConfig.fileUploads.enabled === true}
                disabled={busy || newSessionDraft.loading}
                onSelect={(prompt) => {
                  setMessage(prompt);
                  composerRegionRef.current
                    ?.querySelector("textarea")
                    ?.focus({ preventScroll: true });
                }}
              />
            ) : null}
          </>
        ) : null
      }
      chats={
        chatList ? (
          <RecentSessions workspaceId={workspaceId} onShownChange={setRecentChatsShown} />
        ) : null
      }
      chatsShown={recentChatsShown}
      notices={
        <>
          {launchSkillCapabilityId ? (
            <div className="mb-3">
              <Notice tone="info" title="Implementation guidance selected">
                This installed Skill will be frozen onto this session only. Other workspace sessions
                will not receive it.
              </Notice>
            </div>
          ) : null}

          {creditGap ? (
            <div className="mb-3">
              <CreditRefusalNotice
                gap={creditGap}
                message={refusedCreate?.message}
                refusalCode={refusedCreate?.code}
                workspaceId={workspaceId}
                accountId={workspace?.accountId ?? null}
                canReadBilling={hasAccountPermission(
                  context.accessContext,
                  workspace?.accountId ?? "",
                  "billing:read",
                )}
                canBuyCredits={
                  context.clientConfig.billingMode === "stripe" &&
                  hasAccountPermission(
                    context.accessContext,
                    workspace?.accountId ?? "",
                    "billing:manage",
                  )
                }
                canConnectModel={hasWorkspacePermission(
                  context.accessContext,
                  workspaceId,
                  "connections:write",
                )}
                onChooseModel={busy ? undefined : chooseCoveredModel}
                {...(canTopUpCredits ? { onAddCredits: openCreditTopup } : {})}
                {...(refusedCreate ? { onDismiss: () => setCreateCreditRefusal(null) } : {})}
              />
            </div>
          ) : ownSubscriptionNotice && !ownSubscriptionNotice.dismissible ? (
            // The chosen model waits for a plan: said before Send.
            ownSubscriptionNoticeView
          ) : modelUsesCredits(selectedPolicyRow?.catalog) &&
            hasAccountPermission(
              context.accessContext,
              workspace?.accountId ?? "",
              "billing:read",
            ) ? (
            <div className="mb-3">
              <Suspense fallback={null}>
                <EmptyCreditsNotice
                  creditFunding={selectedPolicyRow?.catalog.creditFunding}
                  workspaceId={workspaceId}
                  accountId={workspace?.accountId ?? null}
                  canBuyCredits={hasAccountPermission(
                    context.accessContext,
                    workspace?.accountId ?? "",
                    "billing:manage",
                  )}
                  canReadBilling
                  {...(canTopUpCredits ? { onAddCredits: openCreditTopup } : {})}
                />
              </Suspense>
            </div>
          ) : null}
          {/* The one-time heads-up is a reminder: below anything about the chosen model. */}
          {!creditGap && ownSubscriptionNotice?.dismissible ? ownSubscriptionNoticeView : null}
        </>
      }
      setupRow={
        chatList || agentChip || visibilitySetup ? (
          <SessionSetupStrip
            placement="above"
            disabled={busy || newSessionDraft.loading}
            agent={agentChip}
            agentError={composerAgent.blocker}
            project={
              chatList
                ? {
                    channels: canCreatePrivateChat
                      ? channelsQuery.channels
                      : channelsQuery.channels.filter(
                          (channel) => channel.visibility !== "private",
                        ),
                    selectedChannelId,
                    onChange: selectProject,
                    onCreate: () => setProjectDialogOpen(true),
                  }
                : null
            }
            runsOn={null}
            visibility={null}
            trailing={
              visibilitySetup ? (
                <ComposerPrivacyButton
                  value={draft.visibility}
                  disabled={setupDisabled}
                  workspaceUnavailable={composerAgent.onlyMe ? AGENT_ONLY_ME_CHAT : null}
                  onChange={changeVisibility}
                />
              ) : null
            }
          />
        ) : undefined
      }
      composer={
        <div ref={composerRegionRef}>
          <ConsoleComposer
            workspaceId={workspaceId}
            composer={createComposer}
            attachments={composerAttachments}
            autoFocus
            disabled={newSessionDraft.loading || submitting}
            fileUploadsEnabled={context.clientConfig.fileUploads.enabled === true}
            placeholder={wording.placeholder}
            messages={wording.composerMessages}
            controlsLeading={
              <>
                <ComposerMobilePlus
                  openRequest={capabilitiesOpenRequest}
                  connectorActions={{
                    accountControls: {
                      groups: connectionAccounts.availableAccountGroups,
                      choices: connectionAccounts.accountChoices,
                      onChoose: connectionAccounts.selectAccount,
                      loading: connectionAccounts.loading,
                      error: connectionAccounts.error,
                      accessDenied: connectionAccounts.accessDenied,
                      onRefresh: () => void connectionAccounts.refresh(),
                      disabled: busy || newSessionDraft.loading,
                    },
                  }}
                  menuSide="top"
                  onManageConnectors={() =>
                    void navigate({
                      to: "/workspaces/$workspaceId/plugins",
                      params: { workspaceId },
                    })
                  }
                  {...(runsOnSetup
                    ? {
                        runsOn: {
                          summary: runsOnSetup.summary,
                          disabled: runsOnSetup.disabled,
                          panel: (
                            <RunsOnMenuBody
                              {...runsOnChoices}
                              disabled={setupDisabled}
                              onChange={setDraft}
                              onComputeChange={setExplicitComputeDraft}
                              onRetryMachines={() => void fleet.refresh()}
                            />
                          ),
                        },
                      }
                    : {})}
                  agentCapabilities={{
                    ...composerAgentCapabilities,
                    disabled: busy || newSessionDraft.loading,
                  }}
                  draftChatSettings={{
                    workspaceId,
                    scope:
                      createVisibility === "private" || personalWorkspace
                        ? "personal"
                        : "workspace",
                    value: draft.agentLearning ?? {},
                    onChange: (agentLearning) =>
                      setDraft((current) => ({ ...current, agentLearning })),
                  }}
                  workspaceId={workspaceId}
                  disabled={busy || newSessionDraft.loading}
                  fileUploadsEnabled={context.clientConfig.fileUploads.enabled === true}
                  servers={context.toolMcpServers}
                  firstPartyTools={firstPartyToolOptions}
                  selection={{
                    mcpServerIds: context.selectedCapabilityToolIds,
                    firstPartyToolIds: draft.firstPartyMcpTools,
                  }}
                  toolsDisabled={busy || newSessionDraft.loading}
                  connectorCustomizing={connectorCustomizing}
                  onConnectorCustomizingChange={(next) => {
                    if (next) setConnectorCustomizing(true);
                    else followWorkspaceConnectors();
                  }}
                  onToolSelectionChange={(selection) => {
                    changeConnectorSelection(selection);
                  }}
                  {...(usageLimitCapability === "enabled"
                    ? {
                        usageLimit: {
                          summary: sessionUsageLimitDraftSummary(usageLimitDraft),
                          disabled: busy || newSessionDraft.loading,
                          panel: (
                            <UsageLimitMenuBody
                              value={usageLimitDraft}
                              disabled={busy || newSessionDraft.loading}
                              showRequiredError={usageLimitSendBlocked}
                              onChange={setUsageLimitDraft}
                            />
                          ),
                        },
                      }
                    : {})}
                  {...(draft.compute.kind === "sandbox"
                    ? {
                        repositories: {
                          selectedCount:
                            context.selectedRepoIds.size +
                            context.selectedPersonalGitHubRepoIds.size +
                            context.manualRepos.filter((repo) => repo.url.trim().length > 0).length,
                          disabled: busy || newSessionDraft.loading,
                          panel: (
                            <WorkspaceRepositoryMenuBody
                              workspaceId={workspaceId}
                              disabled={busy || newSessionDraft.loading}
                              catalogRefresh={repositoryCatalogRefresh}
                              onConnectWorkspaceApp={githubAppConnect.open}
                            />
                          ),
                        },
                      }
                    : {})}
                  {...(draftSecretsOn && canListSecrets
                    ? {
                        secrets: {
                          summary: sessionSecretsSummary(draftVaultPolicy, draftVaultRows),
                          disabled: busy || newSessionDraft.loading,
                          panel: (
                            <SessionSecretsMenuBody
                              vaults={draftVaultRows}
                              policy={draftVaultPolicy}
                              narrowedByParent={false}
                              canEdit
                              disabled={busy || newSessionDraft.loading}
                              loading={draftVaults.loading}
                              error={draftVaults.error}
                              onRetry={() => void draftVaults.refresh()}
                              onPolicyChange={(policy) =>
                                setDraft((current) => {
                                  const { vaultPolicy: _previous, ...rest } = current;
                                  return policy.mode === "all"
                                    ? rest
                                    : { ...rest, vaultPolicy: policy };
                                })
                              }
                              onManage={() =>
                                void navigate({
                                  to: "/workspaces/$workspaceId/secrets",
                                  params: { workspaceId },
                                })
                              }
                            />
                          ),
                        },
                      }
                    : {})}
                />
                {composerAgentCapabilities.customized && !simplifiedInterface ? (
                  <ComposerCapabilitiesChip
                    summary={capabilitySummary(
                      composerAgentCapabilities.draft.values,
                      composerAgentCapabilities.availability,
                    )}
                    disabled={busy || newSessionDraft.loading}
                    onOpen={() =>
                      setCapabilitiesOpenRequest((current) => ({
                        panel: "capabilities",
                        nonce: (current?.nonce ?? 0) + 1,
                      }))
                    }
                  />
                ) : null}
              </>
            }
            controls={
              <div className="@container/model-controls flex min-w-0 flex-1 items-center gap-1.5">
                <SessionModelControl
                  hasImageAttachments={attachments.attachments.some(
                    (file) => file.status !== "failed" && file.contentType.startsWith("image/"),
                  )}
                  modelCatalog={modelCatalog}
                  policyError={newSessionPolicyError}
                  disabled={busy || newSessionDraft.loading}
                  workspaceId={workspaceId}
                  onPolicyChosen={() => setModelProvided(true)}
                />
              </div>
            }
            idleAction={
              <>
                <NewSessionRealtimeControl
                  client={context.client}
                  workspaceId={workspaceId}
                  codexConnected={codexConnected}
                  models={voiceSelection.models}
                  selectedModel={voiceSelection.selectedModel}
                  onSelectModel={voiceSelection.selectModel}
                  // While the chat models load, "choose supported model settings"
                  // is not a real blocker yet.
                  loadState={
                    voiceSelection.loadState === "ready" && modelCatalog.loading
                      ? "loading"
                      : voiceSelection.loadState
                  }
                  modelMenu="context"
                  primary
                  disabled={busy || voiceSendBlocker !== null || personalMachineSelected}
                  disabledReason={
                    voiceSendBlocker === "upload"
                      ? "Wait for attachments to finish before starting voice."
                      : voiceSendBlocker === "policy"
                        ? "Choose supported model settings before starting voice."
                        : voiceSendBlocker === "compute"
                          ? "Choose where this session should run first."
                          : voiceSendBlocker === "agent"
                            ? composerAgent.blocker
                            : voiceSendBlocker !== null &&
                                composerSendBlockerIsLoading(voiceSendBlocker)
                              ? "Wait for the chat to finish loading."
                              : voiceSendBlocker !== null
                                ? (composerSendBlockerNotice(voiceSendBlocker)?.message ?? null)
                                : personalMachineSelected
                                  ? "Start with a message so personal machine access can attach to an accepted turn."
                                  : null
                  }
                  onStart={async (model) => await submitNewSession(model)}
                />
              </>
            }
          />
        </div>
      }
      below={
        <>
          {personalWorkspace ? <PrivateWorkspaceNote /> : null}
          {newSessionDraft.conflict ? <NewSessionDraftSyncNotice /> : null}

          {/* A deploy, restart or lost network makes Opengeni unreachable.
              Reads retry quietly first; if it lasts longer, the composer's
              one connection line replaces every error (see `reconnecting`
              above), the message stays in the composer, and the hooks
              reconnect on their own so Send works again. */}

          {/* A refused start, until the person changes what they send. */}
          <NewSessionCreateFailureNotice
            message={createFailureMessage}
            onDismiss={() => setCreateFailure(null)}
            className="mt-3"
          />

          {/* Send's blocker, when no other surface already explains it. */}
          <ComposerSendBlockerNotice
            blocker={sendBlocker}
            explained={
              fixedResourceCatalogError
                ? [...NEW_SESSION_EXPLAINED_BLOCKERS, "resources"]
                : NEW_SESSION_EXPLAINED_BLOCKERS
            }
            className="mt-3"
            onAction={(action) => {
              if (action === "fix_model_settings") chooseCoveredModel(context.model);
              else if (sendBlocker === "model_catalog") void modelCatalog.refresh();
              else if (sendBlocker === "accounts") void connectionAccounts.refresh();
            }}
          />

          {/* Accounts load quietly with the composer: only a problem shows here,
              never a loading line behind an open menu. */}
          {accountsFailure || connectionAccounts.accountChoiceMessage ? (
            <div role="alert" className="mt-3">
              <Notice
                tone="waiting"
                action={
                  accountsFailure && !connectionAccounts.accessDenied ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void connectionAccounts.refresh()}
                    >
                      Retry
                    </Button>
                  ) : undefined
                }
              >
                {accountsFailure
                  ? connectionAccounts.accessDenied
                    ? connectionAccounts.error
                    : "Couldn't send your message. Try again."
                  : connectionAccounts.accountChoiceMessage}
              </Notice>
            </div>
          ) : null}

          <ComputeTargetControl
            workspaceId={workspaceId}
            defaultSandboxBackend={defaultSandboxBackend}
            draft={draft}
            onChange={setDraft}
            onComputeChange={setExplicitComputeDraft}
            disabled={busy || newSessionDraft.loading}
            personalResourceAccess={{
              names: selectedPersonalResourceNames,
              visibility: createVisibility,
            }}
            fleet={fleet}
            machines={machines}
            rigs={selectableRigs}
            workspaceDefaultRigId={workspace?.defaultRigId ?? null}
            catalogRecovery={{
              error: fixedResourceCatalogError,
              refreshing: personalResourceCatalogRefreshPending,
              onRetry: () => void refreshPersonalResourceCatalogs(),
            }}
            selectedChannelId={selectedChannelId}
            selectionHistory={selectionHistory}
          />
        </>
      }
    >
      {githubAppConnect.element}
      <ChannelCreateDialog
        open={projectDialogOpen}
        name={projectNameDraft}
        busy={channelsQuery.mutating}
        audience={
          projectAudienceOffered
            ? { value: projectAudienceDraft, onChange: setProjectAudienceDraft }
            : undefined
        }
        onNameChange={setProjectNameDraft}
        onOpenChange={(open) => {
          setProjectDialogOpen(open);
          if (!open) {
            setProjectNameDraft("");
            setProjectAudienceDraft("workspace");
          }
        }}
        onSubmit={() => void createProject()}
      />
    </NewChatLayout>
  );
  return createElement(
    LightboxProvider,
    null,
    // In a split, the pane's header first, as every pane's (nothing otherwise).
    <PaneTitleHeader key="pane-header">
      <span className={PANE_TITLE_CLASS}>New session</span>
    </PaneTitleHeader>,
    // One route-level lightbox for whichever view shows.
    pendingFirstMessageView ?? newChatForm,
  );
}
