/** Words many components share: dates, counts, errors and buttons. */
export const commonMessages = {
  "copyButton.copied": "Copied",
  "copyButton.copy": "Copy",
  "markdown.taskDone": "Done",
  "markdown.taskToDo": "To do",
  "counts.agents_one": "{count} agent",
  "counts.agents_other": "{count} agents",
  "counts.annotations_one": "{count} annotation",
  "counts.annotations_other": "{count} annotations",
  "counts.blocks_one": "{count} block",
  "counts.blocks_other": "{count} blocks",
  "counts.commands_one": "{count} command",
  "counts.commands_other": "{count} commands",
  "counts.eligibleCandidates_one": "{count} eligible candidate",
  "counts.eligibleCandidates_other": "{count} eligible candidates",
  "counts.hits_one": "{count} hit",
  "counts.hits_other": "{count} hits",
  "counts.items_one": "{count} item",
  "counts.items_other": "{count} items",
  "counts.queuedPrompts_one": "{count} queued prompt",
  "counts.queuedPrompts_other": "{count} queued prompts",
  "counts.singleSendWaitingMessages_one": "{count} waiting message",
  "counts.singleSendWaitingMessages_other": "{count} waiting messages",
  "counts.sheets_one": "{count} sheet",
  "counts.sheets_other": "{count} sheets",
  "counts.slides_one": "{count} slide",
  "counts.slides_other": "{count} slides",
  "counts.sourceFiles_one": "{count} source file",
  "counts.sourceFiles_other": "{count} source files",
  "counts.steps_one": "{count} step",
  "counts.steps_other": "{count} steps",
  "counts.timelineAnnotations_one": "{count} timeline annotation",
  "counts.timelineAnnotations_other": "{count} timeline annotations",
  "counts.tools_one": "{count} tool",
  "counts.tools_other": "{count} tools",
  /**
   * Generic error copy (`formatErrorMessage` in the SDK) for a failed request, chosen by
   * what failed. `{plan}` is the plan that adds a seat. An unexpected failure adds its
   * support reference with `lib.format.messageReferenceCorrelationid`.
   */
  "errorMessage.requestNotCompleted": "The request could not be completed.",
  "errorMessage.notConfirmed":
    "The request could not be confirmed. Check its status before retrying.",
  "errorMessage.serviceUpdating": "The service is updating. Try again in a moment.",
  "errorMessage.privateConversationsUnavailable":
    "Private conversations are unavailable. Ask an administrator to enable them.",
  "errorMessage.siteNotAvailableForViewer":
    "This app's assistant is not available for this viewer.",
  "errorMessage.siteUsageLimitReached": "This app's assistant has reached its usage limit for now.",
  "errorMessage.siteBusy": "This app's assistant is busy. Try again in a moment.",
  "errorMessage.sitePausedForVisitors": "This app's assistant is paused for visitors right now.",
  "errorMessage.usageLimitReached":
    "Usage limit reached. Wait for the reset or ask an administrator for more usage.",
  "errorMessage.organizationFullAskOwner":
    "This organization is full. Ask an organization owner to upgrade.",
  "errorMessage.askOwnerAboutPlan": "Ask an organization owner about {plan}.",
  "errorMessage.askOwnerToUpgradeToPlan": "Ask an organization owner to upgrade to {plan}.",
  "errorMessage.seatLimitReached":
    "Your organization has reached its seat limit. Upgrade the plan to add people.",
  "errorMessage.talkToUsAboutPlan": "Talk to us about {plan} to add more people.",
  "errorMessage.upgradeToPlanForSeats": "Upgrade to {plan} to add more people.",
  "errorMessage.conversationListChanged": "The conversation list changed. Refresh and try again.",
  "errorMessage.signIn": "Sign in to continue.",
  "errorMessage.subscriptionsAppsOnly":
    "Connected subscriptions are only available in the Opengeni apps. Choose a credit-billed model for API use.",
  "errorMessage.personalWorkspacesOff":
    "Personal workspaces are turned off in this organization. Start new chats and schedules in a shared workspace.",
  "errorMessage.approvalNeedsAccountOwner":
    "Only the person whose own account runs this action can approve it. Ask them to approve it, or decline it.",
  "errorMessage.organizationCannotRunAgents":
    "This organization can't run agents after a review. Request a review if you think this is a mistake.",
  "errorMessage.noPermission": "You don’t have permission to do that.",
  "errorMessage.itemUnavailable": "The requested item is unavailable.",
  "errorMessage.apiCreditsRequired":
    "API usage uses credits, not your plan credit. Add credits to continue.",
  "errorMessage.upgradeForOwnKey": "Upgrade to Pro to use your own key.",
  "errorMessage.addCreditsForOwnKey": "Add credits to use your own key.",
  "errorMessage.upgradeForOwnSubscription": "Upgrade to Pro to use your own subscription.",
  "errorMessage.notEnoughCredits": "There are not enough credits to continue.",
  "errorMessage.tooManyRequests": "Too many requests. Wait a moment and try again.",
  "errorMessage.requestUnavailable": "This request is unavailable. Ask an administrator for help.",
  "errorMessage.conflict": "The request conflicts with the current state. Refresh and try again.",
  "errorMessage.notAccepted": "The request could not be accepted. Check your input and try again.",
  "errorMessage.connectionFailed": "The connection could not be completed. Try again later.",
  "errorMessage.serviceTemporarilyUnavailable":
    "The service is temporarily unavailable. Try again later.",
  "errorMessage.serviceUnavailable": "The service is unavailable. Ask an administrator for help.",
  "errorMessage.attachmentsRequireHttps":
    "Attachments require HTTPS. Open this page over a secure connection.",
  "errorMessage.attachmentsRequireSecureCrypto":
    "Attachments require secure browser cryptography. Use a supported browser over HTTPS.",
  "errorMessage.pageOutOfDate": "This page is out of date. Reload it before trying again.",
  "errorMessage.liveConnectionLost":
    "The live connection could not be restored. Refresh to check the latest state.",
  "field.optional": "Optional",
  "formDialog.cancel": "Cancel",
  "formDialog.close": "Close",
  "formDialog.loading": "Loading",
  "formDialog.working": "Working…",
  "hooks.latestQuestion.theLatestQuestionIsChanging":
    "The latest question is changing queue state. Try again.",
  "hooks.latestQuestion.theLatestQuestionIsIn": "The latest question is in the prompt queue.",
  "hooks.useBrowserSession.noBrowserTabIsSelected": "No browser tab is selected.",
  "hooks.useBrowserSession.theBrowserPageChangedOpen":
    "The browser page changed. Open the options again.",
  "hooks.useBrowserSession.theBrowserSourceIsNo": "The browser source is no longer selected.",
  "hooks.useComposer.deliveryWasInterruptedRetryTo":
    "Delivery was interrupted; retry to reconcile this message.",
  "hooks.useComposer.draftSyncTimedOutRetrying": "Draft sync timed out. Retrying…",
  "hooks.useComposer.messageReferenceCorrelationid": "{message} Reference: {correlationId}.",
  "hooks.useComposer.notConfirmedCheckStatus": "Couldn't confirm it was sent.",
  "hooks.useComposer.notConfirmedCheckStatusWithReference":
    "Couldn't confirm it was sent. Reference: {reference}.",
  "hooks.useComposer.notConfirmedRetry": "Not confirmed. Retry.",
  "hooks.useComposer.notConfirmedRetryToCheck":
    "Not confirmed. Retry to check the same direction change.",
  "hooks.useComposer.seeAttachedContext": "(see attached context)",
  "hooks.useComposer.theDurableComposerDraftIs":
    "The durable composer draft is not ready for delivery.",
  "hooks.useComposer.theRequestCouldNotBe": "Couldn't confirm it was sent.",
  "hooks.useComputerFrameStream.desktopViewLostConnection": "Desktop view lost connection.",
  "hooks.useComputerInputPosture.desktopInputAvailabilityCouldNot":
    "Desktop input availability could not be verified.",
  "hooks.useComputerSession.desktopInputDidNotComplete": "Desktop input did not complete.",
  "hooks.useComputerSession.noDesktopIsSelected": "No desktop is selected.",
  "hooks.useComputerSession.theDesktopSourceIsNo": "The desktop source is no longer selected.",
  "hooks.useComputerSession.theDisplayedDesktopFrameIs":
    "The displayed desktop frame is no longer selected.",
  "hooks.useComputerSession.theSelectedDesktopTargetIs":
    "The selected desktop target is no longer available.",
  "hooks.useMachineChip.live": "Live",
  "hooks.useMachineChip.offline": "Offline",
  "hooks.useMachineChip.sleeping": "Sleeping",
  "hooks.useMachineChip.sleepingSavedAsof": "Sleeping · saved {asOf}",
  "hooks.useMachineChip.waking": "Waking…",
  "hooks.useMachines.itWasMovedSomewhere":
    "It was moved somewhere else at the same moment. Try again.",
  "hooks.useMachines.thatMachineIsOffline": "That machine is offline.",
  "hooks.useMachines.thatMachineIsNoLonger": "That machine is no longer connected.",
  "hooks.useMachines.thatMachineCouldntBeReached": "That machine couldn't be reached. Try again.",
  "hooks.useMachines.itsComputerIsStillStarting":
    "Its computer is still starting up. Try again in a moment.",
  "hooks.useMachines.itsComputerIsntWorking": "Its computer isn't working properly right now.",
  "hooks.useMachines.itsComputerCouldntBeRestored": "Its computer couldn't be restored.",
  "hooks.useMachines.tryAgain": "Try again.",
  "hooks.useMachines.thatMachineHasntReported":
    "That machine hasn't reported its workspace folder. Update the agent on it and reconnect, then try again.",
  "hooks.useMachines.thisChatSWorkingFolder":
    "This chat's working folder isn't inside that machine's workspace. Start a new chat on that machine instead.",
  "hooks.useMachines.onlyTheMachineSOwner": "Only the machine's owner can use it in this chat.",
  "hooks.useMachines.theMachineSOwnerHas":
    "The machine's owner hasn't turned it on in this workspace.",
  "hooks.useNewConversation.newChatsAreNotEnabled": "New chats are not enabled for this product.",
  "hooks.useSandboxFiles.createFile": "create file",
  "hooks.useSandboxFiles.createFolder": "create folder",
  "hooks.useSandboxFiles.fileSaveCancelledBecauseThe":
    "File save cancelled because the workspace changed.",
  "hooks.useSandboxFiles.pathChangedOnTheMachine":
    "{path} changed on the machine. Reload it or explicitly overwrite the live version.",
  "hooks.useSandboxFiles.pathExceedsTheCapturedPreview":
    "{path} exceeds the captured preview limit.",
  "hooks.useSandboxFiles.pathIsNoLongerAvailable": "{path} is no longer available in this capture.",
  "hooks.useSandboxFiles.pathWasNotChangedIn": "{path} was not changed in this captured turn.",
  "hooks.useTranscription.noDiagnosticDetail": "No diagnostic detail.",
  "hooks.useTranscription.transcriptionAdapterStartExceededStarttimeoutms":
    "Transcription adapter start exceeded {startTimeoutMs}ms.",
  "hooks.useTranscription.transcriptionOperationExceededTimeoutmsMs":
    "Transcription {operation} exceeded {timeoutMs}ms.",
  "hooks.useTranscription.unknownTranscriptionAdapterFailure":
    "Unknown transcription adapter failure.",
  "hooks.useTurnQueue.thatQueuedPromptChangedBefore":
    "That queued prompt changed before Steer could be sent.",
  "lib.format.apiCreditsRequired":
    "API usage uses credits, not your plan credit. Add credits to continue. The conversation is preserved.",
  "lib.format.apiCreditsRequiredAskOwner":
    "API usage uses credits, not your plan credit. Ask an organization owner to add credits.",
  "lib.format.apiCreditsRequiredHeadline":
    "API usage uses credits, not your plan credit. Add credits to continue.",
  "lib.format.apiCreditsUnavailable": "No credits are available for API use.",
  "lib.format.modelCreditsUnavailable": "There aren't enough credits for this model.",
  "lib.format.ownKeyCreditsUnavailable": "No credits are available for using your own key.",
  "lib.format.ownKeyUnavailableOnPlan":
    "Your organization's plan doesn't include using your own key.",
  "lib.format.subscriptionUnavailableOnPlan":
    "Your organization's plan doesn't include using your own subscription.",
  "lib.format.byokPaidCreditRequired":
    "Add credits to use your own key. The conversation is preserved.",
  "lib.format.byokPaidCreditRequiredAskOwner":
    "Ask an organization owner to add credits to use your own key.",
  "lib.format.byokPaidCreditRequiredHeadline": "Add credits to use your own key.",
  "lib.format.byokUpgradeRequired":
    "Upgrade to Pro to use your own key. The conversation is preserved.",
  "lib.format.byokUpgradeRequiredAskOwner":
    "Ask an organization owner to upgrade to Pro to use your own key.",
  "lib.format.byokUpgradeRequiredHeadline": "Upgrade to Pro to use your own key.",
  "lib.format.capacityRecoveryExhausted":
    "The connected subscription kept running out of capacity, so automatic retries stopped. Retry, or send a message to continue, once it has capacity again.",
  "lib.format.composerApiCreditsRequired":
    "API usage uses credits, not your plan credit. Add credits to continue.",
  "lib.format.composerApiCreditsRequiredAskOwner":
    "API usage uses credits, not your plan credit. Ask an organization owner to add credits.",
  "lib.format.composerByokPaidCreditRequired": "Add credits to use your own key.",
  "lib.format.composerByokPaidCreditRequiredAskOwner":
    "Ask an organization owner to add credits to use your own key.",
  "lib.format.composerByokUpgradeRequired": "Upgrade to Pro to use your own key.",
  "lib.format.composerByokUpgradeRequiredAskOwner":
    "Ask an organization owner to upgrade to Pro to use your own key.",
  "lib.format.composerSubscriptionUpgradeRequired": "Upgrade to Pro to use your own subscription.",
  "lib.format.composerSubscriptionUpgradeRequiredAskOwner":
    "Ask an organization owner to upgrade to Pro to use your own subscription.",
  "lib.format.days": "{count}d",
  "lib.format.hours": "{count}h",
  "lib.format.messageReferenceCorrelationid": "{message} Reference: {correlationId}.",
  "lib.format.minutes": "{count}m",
  "lib.format.monthlyAgentRunLimitReached": "Monthly agent run limit reached.",
  "lib.format.monthlyTokenLimitReached": "Monthly token limit reached.",
  "lib.format.accountUnavailable":
    "A selected connector account is unavailable. Review accounts in + → Connectors, then edit and send your message.",
  "lib.format.sandboxUnavailableInApp": "The sandbox is unavailable for this organization.",
  "lib.format.providerPaymentUnavailable": "The model provider couldn’t bill this request.",
  "lib.format.modelUnavailable":
    "This chat's model is no longer available. Choose another model to continue.",
  "lib.format.newChatModelUnavailable": "This model isn't available to you. Choose another model.",
  "lib.format.newChatMachineOffline":
    "{machine} is offline. Reconnect it, or choose another place to run this chat.",
  "lib.format.newChatSomeMachineOffline":
    "The machine this chat runs on is offline. Reconnect it, or choose another place to run this chat.",
  "lib.format.newChatMachineUnavailable":
    "The machine this chat runs on is no longer available. Choose another place to run this chat.",
  "lib.format.modelPolicyCredits":
    "This model uses credits, which are off in this workspace. Choose a model paid by a subscription or API key.",
  "lib.format.modelPolicyRefused":
    "This workspace's model policy doesn't allow this model. Choose another model.",
  "lib.format.repositoryUnavailable":
    "{repository} is no longer available to this workspace. Remove the repository from this chat, or restore its GitHub access, then retry.",
  "lib.format.repositoriesUnavailable":
    "These repositories are no longer available to this workspace: {repositories}. Remove them from this chat, or restore their GitHub access, then retry.",
  "lib.format.someRepositoryUnavailable":
    "A repository in this chat is no longer available to this workspace. Remove it from this chat, or restore its GitHub access, then retry.",
  "lib.format.now": "now",
  "lib.format.speedUnavailable":
    "This model can't run at the selected speed. Choose another speed.",
  "lib.format.outOfCreditsThisWorkspace":
    "There aren't enough credits for this model. Add credits, or choose another model. The conversation is preserved.",
  "lib.format.providerBlockedRequest": "The model provider blocked this request.",
  "lib.format.providerBlockedRequestDetail": "The model provider blocked this request. {detail}",
  "lib.format.reconcileBeforeRetry":
    "This client cannot safely retry this uncertain request after remount; reconcile the session before sending again.",
  "lib.format.sessionUsageLimitReached": "This task's usage limit is reached.",
  "lib.format.subscriptionUpgradeRequired":
    "Upgrade to Pro to use your own subscription. The conversation is preserved.",
  "lib.format.subscriptionUpgradeRequiredAskOwner":
    "Ask an organization owner to upgrade to Pro to use your own subscription.",
  "lib.format.subscriptionUpgradeRequiredHeadline": "Upgrade to Pro to use your own subscription.",
  "lib.format.theModelProviderRefusedThe":
    "The model provider refused the request: this deployment's provider quota is exhausted.",
  "lib.format.theModelProviderRejectedThis":
    "The model provider rejected this deployment's engine credentials. Sending messages won't help until the deployment's engine configuration is fixed.",
  "lib.format.theServiceEncounteredADatabase": "The service encountered a database error.",
  "lib.format.thisClientCannotResumeThe":
    "This client cannot resume the workspace. Ask your administrator for a control-capable client.",
  "lib.format.thisSiteSAssistantCan": "This app's assistant can't do that for you.",
  "lib.format.thisSiteSAssistantHas": "This app's assistant has reached its usage limit for now.",
  "lib.format.thisSiteSAssistantIs": "This app's assistant is busy. Try again in a moment.",
  "lib.format.thisSiteSAssistantIs2": "This app's assistant is paused for visitors right now.",
  "lib.format.usageLimitReachedAWorkspace":
    "Usage limit reached. A workspace admin can raise this limit. Your draft is preserved.",
  "lib.format.workspaceUsageLimitReachedAn":
    "Workspace usage limit reached. An organization admin can raise the workspace budget. Your draft is preserved.",
  "lib.format.yourOrganizationDoesnTHave":
    "There aren't enough credits for this model. Add credits, or choose another model.",
  "lib.providerRecovery.anImageFromEarlierIn":
    "A file from earlier in this conversation can't be read from storage",
  "lib.providerRecovery.opengeniToolServiceUnavailable":
    "Opengeni’s tool service is temporarily unavailable",
  "lib.providerRecovery.opengeniFileStorageUnavailable": "File storage can’t be reached",
  "lib.providerRecovery.aRequiredMcpServerIs": "A required MCP server is unreachable",
  "lib.providerRecovery.aRequiredMcpServerIsn": "A required MCP server isn't responding",
  "lib.providerRecovery.aServiceThisTurnDepends":
    "A service this turn depends on is temporarily unavailable",
  "lib.providerRecovery.atTheProvider": "at the provider",
  "lib.providerRecovery.atTheProviderProviderlabel": "at the provider ({providerLabel})",
  "lib.providerRecovery.modelEndedItsResponseUnexpectedly":
    "{model} ended its response unexpectedly",
  "lib.providerRecovery.modelIsOverloadedAt": "{model} is overloaded{at}",
  "lib.providerRecovery.modelIsRateLimitedAt": "{model} is rate limited{at}",
  "lib.providerRecovery.modelIsTemporarilyUnavailableAt": "{model} is temporarily unavailable{at}",
  "lib.providerRecovery.modelStoppedRespondingAt": "{model} stopped responding{at}",
  "lib.providerRecovery.modelStoppedRightAfterCompacting":
    "{model} stopped right after compacting the conversation",
  "lib.providerRecovery.noSandboxCapacityIsAvailable": "No sandbox capacity is available right now",
  "lib.providerRecovery.openAiBlockedEveryTry":
    "OpenAI blocked this answer and every new try. It doesn't say why, and it can be a mistake. Send a message to try again, or switch to another model.",
  "lib.providerRecovery.openAiBlockedRetrying":
    "OpenAI blocked this answer before it was finished. Trying again.",
  "lib.providerRecovery.opengeniCanTReachAn": "{product} can't reach an upstream service",
  "lib.providerRecovery.opengeniIsApplyingAConfiguration":
    "{product} is applying a configuration update",
  "lib.providerRecovery.opengeniIsMovingTheWorkspace":
    "{product} is moving the workspace to a fresh sandbox",
  "lib.providerRecovery.opengeniIsPreparingTheSandbox": "{product} is preparing the sandbox",
  "lib.providerRecovery.opengeniIsRecoveringTheSandbox": "{product} is recovering the sandbox",
  "lib.providerRecovery.opengeniIsSavingTheSandbox": "{product} is saving the sandbox workspace",
  "lib.providerRecovery.yourPlanSRunningComputerLimit":
    "Your organization is running as many computers as its plan allows; this task continues when one frees up",
  "lib.providerRecovery.opengeniRetriedTimesWithoutSuccess_one":
    "{product} retried {count} time without success.",
  "lib.providerRecovery.opengeniRetriedTimesWithoutSuccess_other":
    "{product} retried {count} times without success.",
  "lib.providerRecovery.subjectRetryingAttempt":
    "{subject} — retrying (attempt {attempt} of {maxAttempts})…",
  "lib.providerRecovery.subjectRetryingAutomatically": "{subject} — retrying automatically…",
  "lib.providerRecovery.theModel": "The model",
  "lib.providerRecovery.theSandboxIsnTReady": "The sandbox isn't ready yet",
  "lib.providerRecovery.theSandboxReachedItsMaximum":
    "The sandbox reached its maximum lifetime, so {product} is moving the workspace to a fresh sandbox",
  "lib.providerRecovery.theSandboxServiceIsTemporarily":
    "The sandbox service is temporarily unavailable",
  "lib.providerRecovery.theWorkspaceMachineWasRestarted":
    "The workspace machine couldn't start programs, so it was restarted",
  "lib.providerRecovery.tryAgainInAFew": "Try again in a few minutes, or switch to another model.",
  "lib.providerRecovery.tryAgainInAFew2": "Try again in a few minutes.",
  "lib.subscriptionFailure.acceptedAuthorityUnavailable":
    "This work was accepted before the account move and its account access couldn’t be carried. Send it again.",
  "lib.subscriptionFailure.accountAccessLost":
    "This session lost access to the account it was running on. Send a new message to continue on an account it can use.",
  "lib.subscriptionFailure.accountNeedsSignIn":
    "The account serving this session needs a new sign-in. Reconnect it or choose another account, then send a new message.",
  "lib.subscriptionFailure.accountPlanExcludesModel":
    "The account serving this session can’t use this model on its current plan. Choose another model or account, then send a new message.",
  "lib.subscriptionFailure.accountRefusedRequest":
    "The account serving this session refused this request. Check the account’s access or choose another account, then send a new message.",
  "lib.subscriptionFailure.accountUnavailable":
    "The account serving this session can’t continue this turn. Check the account or choose another one, then send a new message.",
  "lib.subscriptionFailure.apiKeyCreditsExhausted":
    "The model provider is out of API credits. This chat continues automatically when credits are available again or when you change its model.",
  "lib.subscriptionFailure.capacityUnavailable":
    "No account can serve this turn right now. Send a new message once one is available, or switch to another model.",
  "lib.subscriptionFailure.codexPlanNoCapacity":
    "The ChatGPT plans available to this chat don’t provide Codex capacity for this model. Connect an account with access or switch to another model.",
  "lib.subscriptionFailure.codexRateLimited":
    "Codex is rate-limited. This turn continues automatically when an account has capacity again.",
  "lib.subscriptionFailure.codexReloginRequired":
    "The Codex account needs a new sign-in. It must be reconnected.",
  "lib.subscriptionFailure.coreUnsupported":
    "This isn’t available for subscriptions on this server yet.",
  "lib.subscriptionFailure.failoverExhausted":
    "Accounts refused this turn too many times in a row. Send a new message after checking the accounts’ health or capacity.",
  "lib.subscriptionFailure.includedUsageExhausted":
    "This account’s included Codex usage is used up. Extra credits are protected.",
  "lib.subscriptionFailure.leaseBusyExhausted":
    "A previous attempt of this turn kept holding its account, so the turn stopped. Send a new message to try again.",
  "lib.subscriptionFailure.leaseBusyRetrying":
    "This turn couldn’t start on its account yet. It tries again by itself.",
  "lib.subscriptionFailure.modelAccountFailoverExhausted":
    "Model accounts reached this turn’s failover limit. Send a new message after checking the accounts’ health or capacity.",
  "lib.subscriptionFailure.modelNotAllowed":
    "This model isn’t allowed for the subscriptions available here.",
  "lib.subscriptionFailure.noEligibleCapacity":
    "No subscription has capacity for this turn right now. Send a new message once an account is available again.",
  "lib.subscriptionFailure.noSubscriptionPlanIncludesModel":
    "None of the subscriptions available to this turn can run {model}. Choose another model or connect a subscription whose plan includes it.",
  "lib.subscriptionFailure.pinnedAccountDisabled":
    "The account pinned to this chat is turned off. Turn it back on, choose another account, or switch the chat to automatic. Waiting alone won’t fix this.",
  "lib.subscriptionFailure.pinnedAccountIneligible":
    "The account chosen for this session can no longer serve this work. Choose another account or switch the session back to automatic.",
  "lib.subscriptionFailure.pinnedAccountUnavailable":
    "This chat is pinned to an account that has no capacity right now. Switch the chat back to automatic account choice to continue on another account, or send a new message once that account has room again.",
  "lib.subscriptionFailure.providerLocked":
    "This session is tied to a provider that has no capacity right now. Send a new message once an account is available again.",
  "lib.subscriptionFailure.usageLimitReached":
    "The ChatGPT/Codex subscription usage limit has been reached. You can switch this session to a different model in the meantime, or wait for the limit to reset.",
  "lib.subscriptionFailure.usageLimitReachedResetsAt":
    "The ChatGPT/Codex subscription usage limit has been reached. Access resets at {time}. You can switch this session to a different model in the meantime, or wait for the limit to reset.",
  "lib.subscriptionFailure.waitAcceptedAuthorityUnavailable":
    "This work was accepted before the account move and its account access couldn’t be carried. Send it again to continue.",
  "lib.subscriptionFailure.waitAccountNeedsSignIn":
    "The account serving this chat needs a new sign-in. This turn continues once it is reconnected or another account can serve it.",
  "lib.subscriptionFailure.waitAccountRefusedRequest":
    "The account serving this chat refused this request. This turn continues once another account can serve it.",
  "lib.subscriptionFailure.waitAccountsTurnedOff":
    "The accounts that can serve this chat are turned off. This turn continues once one is turned back on or another account is chosen.",
  "lib.subscriptionFailure.waitModelNotAllowed":
    "This model isn’t allowed for the subscriptions available here. This turn continues if that changes.",
  "lib.subscriptionFailure.waitNeedsAttention":
    "This turn is waiting on an account that needs attention. Check the chat’s accounts, or switch to another model.",
  "lib.subscriptionFailure.waitNoEligibleCapacity":
    "No subscription has capacity for this turn right now. It continues automatically when an account is available.",
  "lib.subscriptionFailure.waitPinnedAccountIneligible":
    "The account chosen for this session can no longer serve this work. This turn continues once another account is chosen or the session is switched back to automatic.",
  "lib.subscriptionFailure.waitPinnedAccountUnavailable":
    "This chat is pinned to an account that has no capacity right now. It continues by itself when that account has room again, or sooner on another account once the chat is switched back to automatic account choice.",
  "lib.subscriptionFailure.waitProviderLocked":
    "This session is tied to a provider that has no capacity right now. It continues automatically when an account is available.",
  "lib.transientRetry.actionMayNotHaveGoneThrough":
    "{product} is updating, so that may not have gone through. Try again in a moment.",
  "lib.transientRetry.actionOffline":
    "You're offline, so that may not have gone through. Try again once you're back online.",
  "lib.transientRetry.actionUnreachable":
    "Couldn't reach {product}, so that may not have gone through. Try again in a moment.",
  "lib.transientRetry.offline": "You're offline. We'll reconnect when you're back online.",
  "lib.transientRetry.opengeniIsUpdatingWeLl":
    "{product} is updating. We'll reconnect automatically.",
  "lib.transientRetry.reconnecting": "Reconnecting…",
  "list.loading": "Loading {label}",
  "loadFailure.didNotLoad": "This didn't load. Check your connection, then reload.",
  "loadFailure.partDidNotLoad": "This part didn't load.",
  "loadFailure.reload": "Reload",
  "retryButton.failedAgain": "That didn't work.",
  "retryButton.tryAgain": "Try again",
  "retryButton.tryingAgain": "Trying again…",
  "time.justNow": "Just now",
  "time.minutesAgo_other": "{count} min ago",
  "time.inMinutes_other": "In {count} min",
  "time.hoursAgo_one": "{count} hour ago",
  "time.hoursAgo_other": "{count} hours ago",
  "time.inHours_one": "In {count} hour",
  "time.inHours_other": "In {count} hours",
  "time.yesterday": "Yesterday",
  "time.tomorrow": "Tomorrow",
  "time.daysAgo_one": "{count} day ago",
  "time.daysAgo_other": "{count} days ago",
  "time.inDays_one": "In {count} day",
  "time.inDays_other": "In {count} days",
  "time.todayAt": "Today, {time}",
  "time.tomorrowAt": "Tomorrow, {time}",
  "time.yesterdayAt": "Yesterday, {time}",
  "time.dateTime": "{weekday} {day} {month}, {time}",
  "time.dateTimeWithYear": "{weekday} {day} {month} {year}, {time}",
  "time.weekdayTime": "{weekday} {time}",
  "time.date": "{day} {month}",
  "time.dateWithYear": "{day} {month} {year}",
  "time.exact": "{weekday} {day} {month} {year}, {time} {zone}",
  "time.inUtc": "{label} UTC",
  "time.range": "{start}–{end}",
  "time.rangeAcrossDays": "{start} – {end}",
  "time.labelInZone": "{label} {zone}",
  "time.utc": "UTC",
  "time.zoneTime": "{city} time",
  "time.weekday.mon": "Mon",
  "time.weekday.tue": "Tue",
  "time.weekday.wed": "Wed",
  "time.weekday.thu": "Thu",
  "time.weekday.fri": "Fri",
  "time.weekday.sat": "Sat",
  "time.weekday.sun": "Sun",
  "time.month.jan": "Jan",
  "time.month.feb": "Feb",
  "time.month.mar": "Mar",
  "time.month.apr": "Apr",
  "time.month.may": "May",
  "time.month.jun": "Jun",
  "time.month.jul": "Jul",
  "time.month.aug": "Aug",
  "time.month.sep": "Sep",
  "time.month.oct": "Oct",
  "time.month.nov": "Nov",
  "time.month.dec": "Dec",
} as const;
