/** A chat's own status, list, commands and usage. */
export const sessionsMessages = {
  "openGeniChat.askAnything": "Ask anything…",
  "openGeniChat.closeChats": "Close chats",
  "openGeniChat.howCanIHelp": "How can I help?",
  "openGeniChat.newChatsAreNotEnabled": "New chats are not enabled for this product.",
  "openGeniChat.openChats": "Open chats",
  "openGeniChat.send": "Send",
  "native.timeline.sessionList.runs_one": "{count} run",
  "native.timeline.sessionList.runs_other": "{count} runs",
  "native.timeline.sessionList.runsAtLeast_other": "{count}+ runs",
  "openGeniLinks.fileIsTooLargeTo": "File is too large to download here.",
  "providerRecoveryNotice.theTurnContinuesAutomaticallyAs":
    "The turn continues automatically as soon as the sandbox is ready.",
  "providerRecoveryNotice.theTurnContinuesAutomaticallyOnceItsBack":
    "The turn continues automatically as soon as it's back.",
  "providerRecoveryNotice.yourMessageIsSavedOpengeni":
    "{product} keeps retrying automatically for a few minutes.",
  "sessionAdmission.allowFailed": "That couldn’t be confirmed. Refresh the chat and try again.",
  "sessionAdmission.allowForThisChat": "Allow for this chat",
  "sessionAdmission.allowing": "Allowing…",
  "sessionAdmission.aMember": "another member",
  "sessionAdmission.approvedElsewhereBody":
    "You sent it for “{approved}”, but this chat now runs on “{machine}”. It only runs on the machine it was sent for.",
  "sessionAdmission.approvedElsewhereNext":
    "Run it on “{approved}”, or remove it from the queue and send it again to use “{machine}”.",
  "sessionAdmission.approvedElsewhereOfflineNext":
    "“{approved}” is offline right now. Run it there once it’s back, or remove it from the queue and send it again to use “{machine}”.",
  "sessionAdmission.approvedElsewhereTitle": "Your message is waiting for “{approved}”",
  "sessionAdmission.approvedElsewhereUnavailableNext":
    "“{approved}” isn’t available to this chat right now. Remove the message from the queue and send it again to use “{machine}”.",
  "sessionAdmission.cantRetryNote": "Someone who can control this chat can try again.",
  "sessionAdmission.chooseAMachineForThisChat": "Choose a machine for this chat",
  "sessionAdmission.chooseMachine": "Choose machine",
  "sessionAdmission.continueWaitingWork_one": "Continue with it",
  "sessionAdmission.continueWaitingWork_other": "Continue with them",
  "sessionAdmission.continueWaitingWorkFailed":
    "That could not be confirmed. Refresh the chat and try again.",
  "sessionAdmission.continueWaitingWorkNeedsYourTurn":
    "Send a message in this chat first. The agent can then continue with them under your access.",
  "sessionAdmission.continuingWaitingWork": "Continuing…",
  "sessionAdmission.copyRequestTo": "Copy request to {owner}",
  "sessionAdmission.genericBody": "{product} couldn’t start your next message.",
  "sessionAdmission.genericNext":
    "Try again. If it still doesn’t start, ask a workspace admin to look into it.",
  "sessionAdmission.genericTitle": "Couldn't start",
  "sessionAdmission.grantBody":
    "Your next message needs a machine or other personal resource that isn’t allowed for this chat.",
  "sessionAdmission.grantNext":
    "The resource’s owner can allow it for this chat. The message starts by itself once they do.",
  "sessionAdmission.grantTitle": "Not allowed for this chat",
  "sessionAdmission.machineAccessBody": "This chat isn’t allowed to use “{machine}”.",
  "sessionAdmission.machineAccessOthersBody":
    "This chat isn’t allowed to use {owner}’s machine “{machine}”.",
  "sessionAdmission.machineAccessOthersNext":
    "Only {owner} can allow it. The message starts by itself once they do.",
  "sessionAdmission.machineAccessOwnerNext":
    "Allow it for this chat and your message starts right away.",
  "sessionAdmission.machineAccessOwnerPausedNext":
    "Allow it for this chat. Your message starts when the chat is resumed.",
  "sessionAdmission.machineAccessOwnerSettingsNext":
    "Allow it in the machine’s settings. Your message starts by itself once you do.",
  "sessionAdmission.machineAccessOwnerSettingsPausedNext":
    "Allow it in the machine’s settings. Your message starts when the chat is resumed.",
  "sessionAdmission.machineAccessSharedNote":
    "People in this workspace will see what the agent does on the machine.",
  "sessionAdmission.machineAccessTitle": "Machine access needed",
  "sessionAdmission.machineChangeFailed":
    "The machine change could not be confirmed. Refresh and try again.",
  "sessionAdmission.machineChangedNext": "The message starts by itself.",
  "sessionAdmission.machineChangedTitle": "Starting on the new machine",
  "sessionAdmission.machineOffBody":
    "“{machine}” is turned off in this workspace, so this chat can’t use it.",
  "sessionAdmission.machineOffTitle": "Machine turned off",
  "sessionAdmission.membershipBody":
    "The person who sent this message no longer has access to this workspace.",
  "sessionAdmission.membershipNext":
    "A workspace admin can restore their access. The message starts by itself once they do.",
  "sessionAdmission.membershipTitle": "Workspace access needed",
  "sessionAdmission.messagesWaitingExplanation":
    "This chat runs on {owner}’s personal machine “{machine}”. Only {owner} can start work there, so messages from other people wait for {owner}.",
  "sessionAdmission.messagesWaitingForYouExplanation":
    "This chat runs on your personal machine “{machine}”, so only your messages can start work there.",
  "sessionAdmission.messagesWaitingForYouNext_one":
    "Your next message brings it to the agent. Say what you want done with it.",
  "sessionAdmission.messagesWaitingForYouNext_other":
    "Your next message brings them to the agent. Say what you want done with them.",
  "sessionAdmission.messagesWaitingForYouTitle_one": "A message from {people} is waiting for you",
  "sessionAdmission.messagesWaitingForYouTitle_other":
    "{count} messages from {people} are waiting for you",
  "sessionAdmission.moving": "Moving…",
  "sessionAdmission.needsDifferentMachineTitle": "This message needs a different machine",
  "sessionAdmission.noMachineChoices":
    "No workspace or cloud machine is available for this chat right now.",
  "sessionAdmission.notApprovedHereBody":
    "It was sent before this chat moved to “{machine}”, so it isn’t approved for this machine.",
  "sessionAdmission.notApprovedHereNext":
    "Remove it from the queue and send it again to use “{machine}”, or move the chat to a workspace or cloud machine.",
  "sessionAdmission.notApprovedHereTitle": "Your message can’t run on “{machine}”",
  "sessionAdmission.otherMachineDraftNext":
    "Your draft stays here. Choose a machine you can use, or ask {owner} about sharing this machine with the workspace.",
  "sessionAdmission.otherMachineExplanation":
    "This chat runs on {owner}’s personal machine “{machine}”. Only {owner} can start new work there.",
  "sessionAdmission.otherMachineQueuedNext":
    "Choose a workspace or cloud machine, or ask {owner} about sharing this machine with the workspace. The message starts by itself once the chat is on a machine its sender can use.",
  "sessionAdmission.otherMachineWorkNote":
    "Updates from agents you start here also wait for {owner}.",
  "sessionAdmission.othersApprovedElsewhereBody":
    "{owner} sent it for another machine, so it can’t run on “{machine}”.",
  "sessionAdmission.othersApprovedElsewhereNext":
    "{owner} can move the chat back to that machine, or send the message again here.",
  "sessionAdmission.othersApprovedElsewhereTitle": "A message is waiting for another machine",
  "sessionAdmission.othersMessagesWaitingNext_one":
    "{owner}’s next message brings it to the agent.",
  "sessionAdmission.othersMessagesWaitingNext_other":
    "{owner}’s next message brings them to the agent.",
  "sessionAdmission.othersMessagesWaitingTitle_one":
    "A message from {people} is waiting for {owner}",
  "sessionAdmission.othersMessagesWaitingTitle_other":
    "{count} messages from {people} are waiting for {owner}",
  "sessionAdmission.othersUpdatesWaitingNext": "Only {owner} can let the agent continue with them.",
  "sessionAdmission.othersUpdatesWaitingTitle_one":
    "An update from {people}’s agents is waiting for {owner}",
  "sessionAdmission.othersUpdatesWaitingTitle_other":
    "{count} updates from {people}’s agents are waiting for {owner}",
  "sessionAdmission.ownMachineDraftNext":
    "Your draft stays here. Choose a workspace or cloud machine, or ask a workspace admin to share this machine.",
  "sessionAdmission.ownMachineExplanation":
    "This chat runs on your personal machine “{machine}”. Messages from other people cannot start work on it.",
  "sessionAdmission.ownMachineQueuedNext":
    "Choose a workspace or cloud machine, or ask a workspace admin to share this machine. The message starts by itself once the chat is on a machine its sender can use.",
  "sessionAdmission.ownMachineSharedHeadsUp":
    "This chat runs on your personal machine “{machine}”. People in this workspace see what the agent does on it.",
  "sessionAdmission.ownerRequest":
    "This chat runs on your personal machine “{machine}”, so my message can't start there. Could you make the machine available to the workspace, or help me choose a shared machine?",
  "sessionAdmission.pausedNote": "This chat is also paused. The message starts when it’s resumed.",
  "sessionAdmission.permissionBody": "A permission check stopped your next message.",
  "sessionAdmission.permissionNext":
    "The owner of this chat’s machine or resources, or a workspace admin, can fix this. The message starts by itself once they do.",
  "sessionAdmission.permissionTitle": "Permission needed",
  "sessionAdmission.preSendTitle": "Choose a machine before sending",
  "sessionAdmission.refreshFailed": "Session status could not be refreshed. Try refreshing again.",
  "sessionAdmission.refreshSessionStatus": "Refresh session status",
  "sessionAdmission.refreshing": "Refreshing…",
  "sessionAdmission.requestCopied": "Request copied",
  "sessionAdmission.requestCopiedNote":
    "Paste it into a message to the owner. Nothing has been sent.",
  "sessionAdmission.retryFailed":
    "That couldn’t be confirmed. Check the chat’s status before trying again.",
  "sessionAdmission.runOnApprovedMachine": "Run it on {approved}",
  "sessionAdmission.savedMessageMachineNote": "Use a workspace or cloud machine for this message.",
  "sessionAdmission.starting": "Starting…",
  "sessionAdmission.theMachineOwner": "the machine owner",
  "sessionAdmission.tryAgain": "Try again",
  "sessionAdmission.updatesWaitingExplanation":
    "This chat runs on {owner}’s personal machine “{machine}”. Only {owner} can let the agent use it, so updates from other people’s agents wait until {owner} continues.",
  "sessionAdmission.waitingForYouExplanation":
    "This chat runs on your personal machine “{machine}”, and only you can let the agent use it.",
  "sessionAdmission.waitingForYouNext":
    "Continue to let the agent read them now, with your access.",
  "sessionAdmission.waitingForYouTitle_one": "An update from {people}’s agents is waiting for you",
  "sessionAdmission.waitingForYouTitle_other":
    "{count} updates from {people}’s agents are waiting for you",
  "sessionAdmission.yourMessagesWaitingNext_one":
    "{owner}’s next message brings it to their agent. To run it yourself, move the chat to a machine you can use.",
  "sessionAdmission.yourMessagesWaitingNext_other":
    "{owner}’s next message brings them to their agent. To run them yourself, move the chat to a machine you can use.",
  "sessionAdmission.yourMessagesWaitingTitle_one": "Your message is waiting for {owner}",
  "sessionAdmission.yourMessagesWaitingTitle_other":
    "{count} of your messages are waiting for {owner}",
  "sessionAdmission.yourUpdatesWaitingNext":
    "{owner} can continue with them from this chat. To run your own work now, move the chat to a machine you can use.",
  "sessionAdmission.yourUpdatesWaitingTitle_one":
    "An update from your agents is waiting for {owner}",
  "sessionAdmission.yourUpdatesWaitingTitle_other":
    "{count} updates from your agents are waiting for {owner}",
  "sessionAgentsModel.active": "Active",
  "sessionAgentsModel.completed": "Completed",
  "sessionAgentsModel.couldNotStartItsNextStep": "Could not start its next step",
  "sessionAgentsModel.failed": "Failed",
  "sessionAgentsModel.idle": "Idle",
  "sessionAgentsModel.needsYou": "Needs you",
  "sessionAgentsModel.needsYouFor": "Needs you · {duration}",
  "sessionAgentsModel.paused": "Paused",
  /** The agents chip's detail: how many helper agents are paused. */
  "sessionAgentsModel.pausedCount_other": "{count} paused",
  /** The agents chip's detail: how many helper agents are running. */
  "sessionAgentsModel.runningCount_other": "{count} running",
  "sessionAgentsModel.stuck": "Stuck",
  "sessionAgentsModel.waitingForYourInputSince": "Waiting for your input since {time}",
  "sessionChrome.actionNotConfirmed": "Action not confirmed",
  "sessionChrome.activity": "Activity",
  "sessionChrome.autocontinuationsConsecutiveUnattendedContinues":
    "{autoContinuations} consecutive unattended continues",
  "sessionChrome.automation": "Automation",
  "sessionChrome.blocked": "Blocked",
  "sessionChrome.blockedBySessionFailure": "Blocked by session failure",
  "sessionChrome.childCannotStart": "Child can't start",
  "sessionChrome.childNeedsInput": "Child needs input",
  "sessionChrome.childPaused": "Child paused",
  "sessionChrome.childProgress": "Child progress",
  "sessionChrome.childResult": "Child result",
  "sessionChrome.childUnblocked": "Child unblocked",
  "sessionChrome.childWaiting": "Child waiting",
  "sessionChrome.clear": "Clear",
  "sessionChrome.clearGoal": "Clear goal",
  "sessionChrome.closeActivity": "Close activity",
  "sessionChrome.closeLabel": "Close {label}",
  "sessionChrome.commandResult": "Command result",
  "sessionChrome.commandResults": "Command results",
  "sessionChrome.commands_one": "{count} command",
  "sessionChrome.commands_other": "{count} commands",
  "sessionChrome.commands2": "Commands",
  "sessionChrome.compactionFailedGoalHeld":
    "Stopped because the conversation history could not be compacted. Send a message or run Compact to continue.",
  "sessionChrome.continuesAtClocktime": "Continues at {clockTime}.",
  "sessionChrome.createdElapsedAgo": "· Created {elapsed} ago",
  "sessionChrome.currentWorkStopping": "Current work stopping",
  "sessionChrome.deleteThisQueuedPrompt": "Delete this queued prompt",
  "sessionChrome.dismiss": "Dismiss",
  "sessionChrome.dismissAll": "Dismiss all",
  "sessionChrome.dismissIncomingCommandResults": "Dismiss incoming command results",
  "sessionChrome.dismissIncomingPendingkindlabel": "Dismiss incoming {pendingKindLabel}",
  "sessionChrome.dismissUnconfirmedQueuedPrompt": "Dismiss unconfirmed queued prompt",
  "sessionChrome.done": "Done",
  "sessionChrome.doneWhen": "Done when",
  "sessionChrome.editInComposer": "Edit in composer",
  "sessionChrome.editMessage": "Edit message",
  "sessionChrome.editQueuedPromptIndex": "Edit queued prompt {index}",
  "sessionChrome.goal": "Goal",
  "sessionChrome.goalActionNotConfirmedError": "Goal action not confirmed. {error}",
  "sessionChrome.goalAndActions": "Goal and actions",
  "sessionChrome.goalPrefix": "Goal ·",
  "sessionChrome.goalValue": "Goal · {value}",
  "sessionChrome.goalWake": "Goal wake",
  "sessionChrome.held": "Held",
  "sessionChrome.inboxAgentsAndCommands": "Inbox, agents and commands",
  "sessionChrome.incoming": "Incoming",
  "sessionChrome.incomingUpdates": "Incoming updates",
  "sessionChrome.insufficientOpengeniCreditsAddCredits":
    "Insufficient {product} credits. Add credits before resuming.",
  "sessionChrome.lengthBackgroundCommandsAreNo":
    "{length} background commands are no longer running because their sandbox was shut down or lost. Whether they finished is unknown.",
  "sessionChrome.lengthIncoming": "{length} incoming",
  "sessionChrome.messageNotSent": "Message not sent",
  "sessionChrome.monthlyAgentRunLimitReached":
    "Monthly agent run limit reached. Resume when the run limit allows.",
  "sessionChrome.monthlyModelSpendingLimitReached":
    "Monthly model spending limit reached. Resume when the spending limit allows.",
  "sessionChrome.moveDown": "Move down",
  "sessionChrome.moveQueuedPromptIndexDown": "Move queued prompt {index} down",
  "sessionChrome.moveQueuedPromptIndexUp": "Move queued prompt {index} up",
  "sessionChrome.moveUp": "Move up",
  "sessionChrome.needsAttention": "Needs attention",
  "sessionChrome.needsYouAnswer": "Needs your answer",
  "sessionChrome.needsYouApproval": "Needs your approval",
  "sessionChrome.needsYouMore": "{title} (+{count} more)",
  "sessionChrome.needsYouLabel": "{label}: {title}",
  "sessionChrome.noAgentDetails": "No agent details.",
  "sessionChrome.noConnectedPlanIncludesThisGoalModel":
    "No connected account's plan includes this goal's model. Choose another model or account, then resume.",
  "sessionChrome.noprogressstreakStalled": "{noProgressStreak} stalled",
  "sessionChrome.notConfirmed": "Not confirmed",
  "sessionChrome.notConfirmedCheckTheQueue": "Not confirmed. Check the queue before retrying.",
  "sessionChrome.opengeniUsageAllowanceExhaustedResume":
    "{product} usage allowance exhausted. Resume when your allowance is available.",
  "sessionChrome.pause": "Pause",
  "sessionChrome.pauseGoal": "Pause goal",
  "sessionChrome.paused": "Paused",
  "sessionChrome.pausedAtTheAutomaticContinuation":
    "Paused at the automatic continuation cap. New input (a child result, an agent message, or your prompt) resumes it; you can also resume it here.",
  "sessionChrome.pausedAtTheTaskS":
    "Paused at the task's usage limit. Raise or remove the limit, then resume.",
  "sessionChrome.pausedByAnAdmissionLimit":
    "Paused by an admission limit. Resume when the blocker is resolved.",
  "sessionChrome.pausedAfterAFailedTurn":
    "The goal's last automatic turn failed. Send a message or resume the goal to continue.",
  "sessionChrome.pausedAfterRepeatedFailures":
    "The goal's last automatic turns kept failing. Send a message or resume the goal to continue.",
  "sessionChrome.pausedByTheAgentIt":
    "Paused by the agent: it is waiting on a human decision before continuing.",
  "sessionChrome.pausedManuallyByAPerson":
    "Paused manually by a person or an API call. Resume to let the goal continue on its own.",
  // The goal pill's short pause reasons, shown after "Paused · ". Keep each to a word or two:
  // the goal panel carries the full explanation.
  /** The agent paused its own goal to wait for a person's decision. */
  "sessionChrome.pausedReasonAgent": "agent",
  /** The deployment's usage allowance ran out. */
  "sessionChrome.pausedReasonAllowance": "allowance",
  /** The monthly model spending limit was reached. */
  "sessionChrome.pausedReasonBudget": "budget",
  /** The goal reached its cap of automatic continuations; new input resumes it. */
  "sessionChrome.pausedReasonCap": "cap",
  /** The workspace ran out of credits. */
  "sessionChrome.pausedReasonCredits": "credits",
  /** The goal's automatic turn failed in a way a person must fix; a message resumes it. */
  "sessionChrome.pausedReasonFailed": "failed",
  /** Several automatic turns in a row failed; a message resumes the goal. */
  "sessionChrome.pausedReasonFailures": "repeated failures",
  /** An admission limit or the application's usage policy paused the goal. */
  "sessionChrome.pausedReasonLimits": "limits",
  /** A person (or an API call) paused the goal. */
  "sessionChrome.pausedReasonManually": "manually",
  /** The selected model is unavailable. */
  "sessionChrome.pausedReasonModel": "model",
  /** No usable model account's plan includes the goal's model. */
  "sessionChrome.pausedReasonPlan": "plan",
  /** A model policy blocks the selected model. */
  "sessionChrome.pausedReasonPolicy": "policy",
  "sessionChrome.pausedSuffix": "Paused · {suffix}",
  "sessionChrome.placingInQueue": "Placing in queue",
  "sessionChrome.previousWorkStopping": "Previous work stopping",
  "sessionChrome.pursuing": "Pursuing",
  "sessionChrome.queued": "Queued",
  "sessionChrome.queuedCount_one": "{count} queued",
  "sessionChrome.queuedCount_other": "{count} queued",
  "sessionChrome.queuedcountQueuedNeedsAttention": "{queuedCount} queued · needs attention",
  "sessionChrome.queuedcountVoiceRequestsQueued": "{queuedCount} voice requests queued",
  "sessionChrome.queuedMessagesAndActions": "Queued messages and actions",
  "sessionChrome.queuedPromptCount_one": "{count} queued prompt",
  "sessionChrome.queuedPromptCount_other": "{count} queued prompts",
  "sessionChrome.queuedPrompts": "Queued prompts",
  "sessionChrome.queueNeedsAttention": "Queue needs attention",
  "sessionChrome.queueUnavailable": "Queue unavailable.",
  "sessionChrome.queueUnavailable2": "Queue unavailable",
  "sessionChrome.removeQueuedPromptIndex": "Remove queued prompt {index}",
  "sessionChrome.resolveTheSessionFailureThen":
    "Send a message or use Retry to continue this goal.",
  "sessionChrome.resume": "Resume",
  "sessionChrome.resumeGoal": "Resume goal",
  "sessionChrome.retry": "Retry",
  "sessionChrome.running": "Running",
  "sessionChrome.secretUseAnswer": "Secret use",
  "sessionChrome.sessionActivity": "Session activity",
  "sessionChrome.setupFinished": "Setup finished",
  "sessionChrome.singleSendDeleteThisMessage": "Delete this message",
  "sessionChrome.singleSendDismissUnconfirmed": "Dismiss unconfirmed message",
  "sessionChrome.singleSendEditMessageIndex": "Edit message {index}",
  "sessionChrome.singleSendInstruction": "Instruction",
  "sessionChrome.singleSendMoveMessageIndexDown": "Move message {index} down",
  "sessionChrome.singleSendMoveMessageIndexUp": "Move message {index} up",
  "sessionChrome.singleSendNotConfirmedCheck":
    "Not confirmed. Check your waiting messages before retrying.",
  "sessionChrome.singleSendRemoveMessageIndex": "Remove message {index}",
  "sessionChrome.singleSendVoiceHandoffWaiting": "Voice handoff waiting",
  "sessionChrome.singleSendVoiceRequestsWaiting": "{queuedCount} voice requests waiting",
  "sessionChrome.singleSendVoiceRequestWaiting": "Voice request waiting",
  "sessionChrome.singleSendWaiting": "Waiting",
  "sessionChrome.singleSendWaitingCount_one": "{count} waiting message",
  "sessionChrome.singleSendWaitingCount_other": "{count} waiting messages",
  "sessionChrome.singleSendWaitingMessages": "Waiting messages",
  "sessionChrome.singleSendWaitingMessagesAndActions": "Waiting messages and actions",
  "sessionChrome.singleSendWaitingMessagesNeedAttention": "Waiting messages need attention",
  "sessionChrome.singleSendWaitingNeedsAttention": "{queuedCount} waiting · needs attention",
  "sessionChrome.singleSendWaitingShortCount_one": "{count} waiting",
  "sessionChrome.singleSendWaitingShortCount_other": "{count} waiting",
  "sessionChrome.singleSendWaitingUnavailable": "Waiting messages unavailable",
  "sessionChrome.singleSendWaitingUnavailableSentence": "Waiting messages unavailable.",
  "sessionChrome.steer": "Steer",
  "sessionChrome.steerAllQueuedMessages_one": "Steer {count} queued message",
  "sessionChrome.steerAllQueuedMessages_other": "Steer {count} queued messages",
  "sessionChrome.steerAllTip":
    "The agent reads these messages together, in order, as soon as it can. Running tools aren't cut off.",
  "sessionChrome.steerCount_one": "Steer {count}",
  "sessionChrome.steerCount_other": "Steer {count}",
  "sessionChrome.steerLatestQueuedMessage": "Steer latest queued message",
  "sessionChrome.steerQueuedPromptIndex": "Steer queued prompt {index}",
  "sessionChrome.steerTip":
    "The agent reads this message as soon as it can, usually within seconds. Running tools aren't cut off.",
  "sessionChrome.theApplicationSUsagePolicy":
    "The application's usage policy blocks another run. Resume when it allows.",
  "sessionChrome.theSelectedModelIsBlocked":
    "The selected model is blocked by policy. Choose an allowed model before resuming.",
  "sessionChrome.theSelectedModelIsUnavailable":
    "The selected model is unavailable. Choose an available model before resuming.",
  "sessionChrome.upArrowKey": "Up arrow",
  "sessionChrome.update": "Update",
  "sessionChrome.usageLimit": "usage limit",
  "sessionChrome.videoResult": "Video result",
  "sessionChrome.voiceHandoffQueued": "Voice handoff queued",
  "sessionChrome.voiceRequestQueued": "Voice request queued",
  "sessionChrome.waitChecksAgain":
    "Checks again at {clockTime} · resumes sooner if an update arrives",
  "sessionChrome.waitDetails": "Wait details",
  "sessionChrome.waitDue": "Due",
  "sessionChrome.waitEnded": "Wait ended",
  "sessionChrome.nobodyAnswered": "Nobody answered in time",
  "sessionChrome.waitFallback": "Waiting for work in progress",
  "sessionChrome.waitLabel": "{reason}. {detail}",
  "sessionChrome.waiting": "Waiting",
  "sessionChrome.waitingForInputValueUntil":
    "Waiting for input{value}{until}. Relevant session input—including a child result, background-command result, agent message, schedule, or your prompt—wakes it sooner.",
  "sessionChrome.waitingForOtherSessionWork":
    "Waiting for other session work to finish before the goal continues automatically.",
  "sessionChrome.waitingToBeIncludedIn": "Waiting to be included in an agent turn.",
  "sessionChrome.waitingToContinueAutomatically": "Waiting to continue automatically.",
  "sessionChrome.waitRecheckDue": "Recheck due · waiting to resume",
  "sessionChrome.waitStatus": "Wait status",
  "sessionCommandsPanel.backgroundCommand": "Background command",
  "sessionCommandsPanel.backgroundCommand2": "background command",
  "sessionCommandsPanel.commandStatusUnavailable": "Command status unavailable",
  "sessionCommandsPanel.commandsUnavailable": "Commands unavailable.",
  "sessionCommandsPanel.expandCommand": "Expand command",
  "sessionCommandsPanel.loadingCommands": "Loading commands…",
  "sessionCommandsPanel.noBackgroundCommandsRunning": "No background commands running.",
  "sessionCommandsPanel.retry": "Retry",
  "sessionCommandsPanel.running": "Running",
  "sessionCommandsPanel.startedClocktime": "Started {clockTime}",
  "sessionCommandsPanel.stop": "Stop",
  "sessionCommandsPanel.stopCommandpreview": "Stop {commandPreview}",
  "sessionCommandsPanel.stopping": "Stopping…",
  "sessionCommandsPanel.stopRequestedStatusUnavailable": "Stop requested · status unavailable",
  "sessionConversation.archivedConversationReadOnly": "Archived conversation · Read only",
  "sessionConversation.loadingPreview": "Loading preview…",
  "sessionConversation.retry": "Retry",
  "sessionConversation.sitePreviewUnavailable": "App preview unavailable",
  "sessionConversation.tryAgain": "Try again",
  "sessionConversation.yourAnswerWasnTSent": "Your answer wasn't sent. Try again.",
  "sessionFeedbackModel.rateThisReply": "Rate this reply",
  "sessionFeedbackModel.rateThisSession": "Rate this session",
  "sessionFeedbackModel.sendFeedback": "Send feedback",
  "sessionFeedbackModel.shareWhatWorkedOrWhat": "Share what worked or what could be better.",
  "sessionFeedbackModel.tellUsWhatCouldMake": "Tell us what could make {product} better.",
  "sessionFeedbackModel.thumbsDown": "Thumbs down",
  "sessionFeedbackModel.thumbsUp": "Thumbs up",
  "sessionList.archive": "Archive",
  "sessionList.archived": "Archived",
  "sessionList.cancel": "Cancel",
  "sessionList.chats": "Chats",
  "sessionList.loadingChats": "Loading chats…",
  "sessionList.newChat": "New chat",
  "sessionList.noChatsYet": "No chats yet",
  "sessionList.rename": "Rename",
  "sessionList.retry": "Retry",
  "sessionList.save": "Save",
  "sessionList.showMore": "Show more",
  "sessionList.undo": "Undo",
  "sessionListModel.older": "Older",
  "sessionListModel.previous7Days": "Previous 7 days",
  "sessionListModel.today": "Today",
  "sessionListModel.yesterday": "Yesterday",
  "sessionProxyScope.chatIsUnavailableRightNow":
    "Chat is unavailable right now. Ask an administrator for help.",
  "sessionProxyScope.couldNotLoadTheConversation": "Could not load the conversation.",
  "sessionProxyScope.messageReferenceCorrelationid": "{message} Reference: {correlationId}.",
  "sessionProxyScope.thisServerDoesNotReport":
    "This server does not report its workspace. Update @opengeni/sdk on the server, or pass workspaceId.",
  "sessionStatusModel.archived": "Archived",
  "sessionStatusModel.cancelled": "Cancelled",
  "sessionStatusModel.failed": "Failed",
  "sessionStatusModel.idle": "Done",
  "sessionStatusModel.limitReached": "Limit reached",
  "sessionStatusModel.queued": "Queued",
  "sessionStatusModel.recovering": "Recovering",
  "sessionStatusModel.running": "Working",
  "sessionStatusModel.stuck": "Stuck",
  "sessionStatusModel.waitingOnYou": "Waiting on you",
  "subscriptionAccount.refusal.inactive": "Unavailable",
  "subscriptionAccount.refusal.personalNotAllowed": "Turned off here",
  "subscriptionAccount.refusal.personalNotOwnerWork": "Not available for this chat",
  "subscriptionAccount.refusal.sessionHasNoOwner": "Needs an owner",
  "subscriptionAccount.status.needsRelogin": "Needs reconnect",
  "subscriptionAccount.status.error": "Error",
  "subscriptionAccount.status.disabled": "Disabled",
  "subscriptionAccount.status.revoked": "Revoked",
  "subscriptionAccount.status.expired": "Expired",
  "subscriptionAccount.status.suspended": "Suspended",
  "subscriptionAccount.status.paused": "Paused",
  "subscriptionAccount.status.inactive": "Inactive",
  "subscriptionAccount.status.limitReached": "Limit reached",
  "subscriptionAccount.fallbackLabel": "Account",
  "subscriptionAccount.genericProvider": "Subscription",
  "subscriptionAccount.source.personal": "Your account",
  "subscriptionAccount.source.workspace": "This workspace",
  "subscriptionAccount.source.organization": "Organization",
  "subscriptionAccount.usage.limitReached": "Limit reached",
  "subscriptionAccount.usage.limitReachedUntil": "Limit reached until {time}",
  "subscriptionAccount.usage.noReading": "No usage reading yet",
  "subscriptionAccount.usage.updated": "Updated {time}",
  "subscriptionAccount.accountUnavailable": "Account unavailable",
  "subscriptionAccount.accountsUnavailable": "Accounts unavailable",
  "subscriptionAccount.automatic": "Automatic",
  "subscriptionAccount.currentAccount": "Current account",
  "subscriptionAccount.lastUsedAccount": "Last used account",
  "subscriptionAccount.chosenAccount": "Chosen account",
  "subscriptionAccount.accountSelection": "Account selection",
  "subscriptionAccount.usageHidden": "Account usage hidden",
  "subscriptionAccount.usageUnavailable": "Usage unavailable",
  "subscriptionAccount.chooseToSeeUsage": "Choose an account to see usage",
  "subscriptionAccount.providerAccount": "{name} account",
  "subscriptionAccount.providerSubscription": "{name} subscription",
  "subscriptionAccount.nearLimit": "Near its limit",
  "subscriptionAccount.retryWith": "Retry with",
  "subscriptionAccount.useForNextTurn": "Use for next turn",
  "subscriptionAccount.emptyUnavailable": "Accounts unavailable.",
  "subscriptionAccount.empty": "No accounts available.",
  "subscriptionAccount.switchFailed": "Couldn't switch: {error}",
  "subscriptionAccount.note.waitingTurn": "Selection saved. Capacity is being rechecked.",
  "subscriptionAccount.note.nextTurn": "Selection saved for the next turn.",
  "subscriptionAccount.note.waiting": "Changing accounts retries the waiting turn.",
  "subscriptionAccount.note.default": "Applies next turn. The current turn keeps its account.",
  "subscriptionAccount.note.idle": "Applies next turn.",
  "usage.allowanceCopy.anOrganizationAdminCanRaise":
    "An organization admin can raise the workspace budget.",
  "usage.allowanceCopy.aWorkspaceAdminCanRaise": "A workspace admin can raise this limit.",
  "usage.allowanceCopy.itDoesnTResetAutomatically": "It doesn't reset automatically.",
  "usage.allowanceCopy.resetsDate": "Resets {date}.",
  "usage.allowanceCopy.usageLimitReached": "Usage limit reached",
  "usage.allowanceCopy.workspaceUsageLimitReached": "Workspace usage limit reached",
  "usage.sessionUsageLimit.amountApiEquivalentModelUsage": "{amount} API-equivalent model usage.",
  "usage.sessionUsageLimit.apiEquivalentModelUsageFor":
    "API-equivalent model usage for this chat and its agents. In-progress requests may take usage above the limit.",
  "usage.sessionUsageLimit.atLeastUsedOfLimit": "At least {used} of {limit}",
  "usage.sessionUsageLimit.atLeastUsedUsed": "At least {used} used",
  "usage.sessionUsageLimit.changeLimit": "Change limit",
  "usage.sessionUsageLimit.couldnTReadThisChat":
    "Couldn't read this chat's usage right now. A set limit still applies.",
  "usage.sessionUsageLimit.couldnTRefreshSoThis":
    "Couldn't refresh, so this may be out of date. The limit still applies.",
  "usage.sessionUsageLimit.dismiss": "Dismiss",
  "usage.sessionUsageLimit.earlierUsageIsStillBeing":
    "Earlier usage is still being counted. You can set a limit when it's ready.",
  "usage.sessionUsageLimit.estimatedFromModelListPrices":
    "Estimated from model list prices, whoever pays for the model. It's not your bill and doesn't change your credits.",
  "usage.sessionUsageLimit.noLimit": "No limit",
  "usage.sessionUsageLimit.openMainTask": "Open main task",
  "usage.sessionUsageLimit.pauseAtLimit": "Pause at {limit}",
  "usage.sessionUsageLimit.preparingUsage": "Preparing usage",
  "usage.sessionUsageLimit.raiseOrRemoveTheLimit": "Raise or remove the limit to continue.",
  "usage.sessionUsageLimit.raiseOrRemoveTheLimit2":
    "Raise or remove the limit, then resume the goal.",
  "usage.sessionUsageLimit.someModelUsageHasNo":
    "Some model usage has no known price, so it isn't counted.",
  "usage.sessionUsageLimit.someoneWhoCanRunThe":
    "Someone who can run the main task can raise or remove its limit.",
  "usage.sessionUsageLimit.thisChatStartedBeforeUsage":
    "This chat started before usage limits, so some earlier usage may be missing.",
  "usage.sessionUsageLimit.thisTaskHasUsedPercent":
    "This task has used {percent}% of its usage limit ({amount}).",
  "usage.sessionUsageLimit.usageLimit": "Usage limit",
  "usage.sessionUsageLimit.usageLimitReached": "Usage limit reached",
  "usage.sessionUsageLimit.usageUnavailable": "Usage unavailable",
  "usageLimitNotice.dismiss": "Dismiss",
  "usageLimitNotice.thisWorkspaceHasReachedIts": "This workspace has reached its usage limit.",
  "usageLimitNotice.thisWorkspaceHasUsedPercent":
    "This workspace has used {percent}% of its usage budget.",
  "usageLimitNotice.youVeReachedYourUsage": "You've reached your usage limit.",
  "usageLimitNotice.youVeUsedPercentOf": "You've used {percent}% of your usage limit.",
  "usageMemberList.aboutAmountAtTheCurrent": "About {amount} at the current budget",
  "usageMemberList.aboutAnEqualShare": "About an equal share",
  "usageMemberList.cancel": "Cancel",
  "usageMemberList.changeLimitForName": "Change limit for {name}",
  "usageMemberList.couldnTSaveTheLimit": "Couldn't save the limit. Refresh and try again.",
  "usageMemberList.countMembersHaveNoIndividual": "{count} members have no individual limit.",
  "usageMemberList.default": "Default",
  "usageMemberList.defaultAmount": "Default · {amount}",
  "usageMemberList.defaultPercent": "Default · {percent}%",
  "usageMemberList.eachPeriodDoesnTGrow": "Each period. Doesn't grow when the budget does.",
  "usageMemberList.enterAnAmountOfZero": "Enter an amount of zero or more.",
  "usageMemberList.equalSharePercent": "Equal share · {percent}%",
  "usageMemberList.fixedAmount": "Fixed amount",
  "usageMemberList.limit": "Limit",
  "usageMemberList.limitForName": "Limit for {name}",
  "usageMemberList.limitReached": "Limit reached",
  "usageMemberList.memberLimitsAddUpTo": "Member limits add up to {percent}% of the budget.",
  "usageMemberList.memberUsage": "Member usage",
  "usageMemberList.multipleAnEqualShare": "{multiple}× an equal share",
  "usageMemberList.nearLimit": "Near limit",
  "usageMemberList.noIndividualLimit": "No individual limit",
  "usageMemberList.noMembersYet": "No members yet.",
  "usageMemberList.percentOfBudget": "{percent}% of budget",
  "usageMemberList.save": "Save",
  "usageMemberList.saving": "Saving…",
  "usageMemberList.shareOfBudget": "Share of budget",
  "usageMemberList.shareOfTheWorkspaceBudget": "Share of the workspace budget",
  "usageMemberList.sharePercent": "Share, percent",
  "usageMemberList.thatSAllowedLimitsAre":
    "That's allowed: limits are ceilings, not reservations. The workspace budget still caps what everyone spends together.",
  "usageMeter.checkingUsage": "Checking usage…",
  "usageMeter.couldnTLoadUsage": "Couldn't load usage",
  "usageMeter.limitReached": "Limit reached",
  "usageMeter.nearLimit": "Near limit",
  "usageMeter.noUsageLimit": "No usage limit",
  "usageMeter.tryAgain": "Try again",
  "usageMeter.workspaceUsage": "Workspace usage",
  "usageMeter.workspaceValue": "Workspace: {value}",
  "usageMeter.yourUsage": "Your usage",
} as const;
