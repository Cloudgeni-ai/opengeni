/** Questions, approvals and secrets the agent asks a person for. */
export const questionsMessages = {
  "approvalSurface.actionsToReview": "Actions to review",
  /**
   * The button that answers an app action's question ("Invite … to your organization?") or an
   * MCP server's question that has nothing to fill in.
   */
  "approvalSurface.allow": "Allow",
  "approvalSurface.approvalNeeded": "Approval needed",
  /** Under an action whose account lacks access; {access} as "organize your Gmail". */
  "approvalSurface.consentAsksFirst":
    "{consent} will ask you to allow {product} to {access} (one time).",
  "approvalSurface.consentAsksFirstMoreAccess":
    "{consent} will ask you to allow {product} more access to {provider} (one time).",
  /** After either of the two lines above, where the action then runs without another press. */
  "approvalSurface.emailSentOnceAllowed": "The email is sent as soon as you allow it.",
  "approvalSurface.goesAheadOnceAllowed": "The action goes ahead as soon as you allow it.",
  /**
   * The same on a card outside the chat, whose button only opens the chat; {action} is that
   * button's label, as "Send email".
   */
  "approvalSurface.consentFirstInChat":
    "{consent} must allow {product} to {access} first. “{action}” opens the chat, where you allow it.",
  "approvalSurface.consentFirstInChatMoreAccess":
    "You need to allow {product} more access to {provider} first. “{action}” opens the chat, where you do that.",
  "approvalSurface.accessStillMissing":
    "{provider} hasn't given {product} access for this yet; you'll be asked to allow it.",
  /** The person closed or declined the provider's page; {consent} as "Google". */
  "approvalSurface.accessNotAllowed":
    "{consent} didn't give {product} the access, so nothing was done.",
  /** They signed in as someone else on the provider's page; {account} as "alice@example.com". */
  "approvalSurface.accessOtherAccount":
    "That was a different account, so nothing was done. Choose {account} on {consent}'s page.",
  "approvalSurface.accessCouldNotBeAsked": "{product} couldn't ask {consent} for the access.",
  "approvalSurface.accessNeedsWeb":
    "This access can't be allowed here. Open the chat on a computer to allow it.",
  "approvalSurface.approveAction": "Approve action",
  /** Approves every waiting action the person may approve, one decision each. */
  "approvalSurface.approveAll": "Approve all {length}",
  "approvalSurface.approving": "Approving…",
  /** Shown in place of the bulk buttons while their decisions are sent. */
  "approvalSurface.approvingIndexOfLength": "Approving {index} of {length}…",
  "approvalSurface.backToReview": "Back to review",
  /** Declines an app action's question without running it. */
  "approvalSurface.cancel": "Cancel",
  /** The empty choice of an MCP server's drop-down question. */
  "approvalSurface.choose": "Choose…",
  /** One action Approve all could not approve; it stays waiting. Selecting it shows its card. */
  "approvalSurface.couldnTApproveTitle": "Couldn't approve {title}: {error}",
  "approvalSurface.couldnTDeclineTitle": "Couldn't decline {title}: {error}",
  /** The card's own decision did not reach the server; Try again sends the same decision. */
  "approvalSurface.couldntSendApproval": "Couldn't approve: {error}",
  "approvalSurface.couldntSendDecline": "Couldn't decline: {error}",
  "approvalSurface.couldnTLoadThisAction":
    "Couldn't load this action, so it can't be approved yet. You can still decline it.",
  /** The status line of a stack of waiting actions. */
  "approvalSurface.countWaiting": "{count} waiting",
  "approvalSurface.decline": "Decline",
  /** Declines every waiting action, one decision each. */
  "approvalSurface.declineAll": "Decline all",
  "approvalSurface.declining": "Declining…",
  "approvalSurface.decliningIndexOfLength": "Declining {index} of {length}…",
  "approvalSurface.lengthActionsAreWaitingFor": "{length} actions are waiting for you",
  "approvalSurface.loadingActionDetails": "Loading action details…",
  "approvalSurface.nextAction": "Next action",
  "approvalSurface.ofLength": "of {length}",
  /** Marks a field an MCP server's question does not require. */
  "approvalSurface.optional": "Optional",
  "approvalSurface.previousAction": "Previous action",
  "approvalSurface.reviewTheActionBeforeIt": "Review the action before it runs.",
  /** Answers an MCP server's question that has fields to fill in. */
  "approvalSurface.sendAnswer": "Send answer",
  "approvalSurface.sendingAnswer": "Sending answer…",
  /** Above an MCP server's question in the middle of a tool call, e.g. "Linear asks". */
  "approvalSurface.serverAsks": "{server} asks",
  /** A waiting action whose review offers no decision yet; a Try again button follows. */
  "approvalSurface.thisActionCanTBeDecided": "This action can't be decided yet.",
  "approvalSurface.tryAgain": "Try again",
  "approvalSurface.viewFullDetails": "View full details",
  "approvalSurface.youDonTHaveAccess":
    "You don't have access to review this action. Ask someone with access to this chat to decide.",
  /** After sending an answer to a question that somebody else answered first. */
  "humanInput.alreadyAnswered": "This question was already answered. Your answer wasn't sent.",
  /** After sending an answer to a question that expired or was withdrawn. */
  "humanInput.noLongerOpen": "This question is no longer open. Your answer wasn't sent.",
  /** Keeps what the person typed when their answer wasn't sent. */
  "humanInput.youWrote": "You wrote: {text}",
  "humanInputDelegation.message": "Let the agent decide: {question}",
  "humanInputDelegation.messageWithMore": "Let the agent decide: {question} (+{more} more)",
  "humanInputForm.back": "Back",
  "humanInputForm.less": "less",
  "humanInputForm.loadingTheExactSkillFiles": "Loading the exact Skill files…",
  "humanInputForm.loadTheExactSkillFiles": "Load the exact Skill files before saving.",
  "humanInputForm.loadTheExactSkillProposal":
    "Load the exact Skill proposal before approving permanent deletion.",
  "humanInputForm.more": "more",
  "humanInputForm.next": "Next",
  "humanInputForm.otherAnswerForVisiblelabel": "{other} answer for {visibleLabel}",
  "humanInputForm.permanentlyDeletesThisSkillAnd":
    "Permanently deletes this Skill and all stored revisions. This cannot be undone; conversations remain unchanged.",
  "humanInputForm.questionOfTotal": "Question {current} of {total}",
  "humanInputForm.recommended": "Recommended",
  "humanInputForm.retryPreview": "Retry preview",
  "humanInputForm.savingActivatesTheseExactFiles":
    "Saving activates these exact files. No additional review is required.",
  "humanInputForm.savingAppliesTheseChanges":
    "Saving applies these changes. No additional review is required.",
  "humanInputForm.scopeFiles_one": "· {scope} · {count} file",
  "humanInputForm.scopeFiles_other": "· {scope} · {count} files",
  "humanInputForm.savingChangesTheOrganization":
    "This changes the Skill for the whole organization.",
  "humanInputForm.skill": "Skill",
  "humanInputForm.somethingElse": "Something else…",
  "humanInputForm.theRequestedSkillRevisionCould":
    "The requested Skill revision could not be verified.",
  "humanInputForm.thisClientCannotPreviewSkill":
    "This client cannot preview Skill files. Ask your administrator for a review-capable client.",
  "humanInputForm.thisQuestionCanTBe": "This question can't be answered here.",
  "humanInputForm.typeYourAnswer": "Type your answer…",
  "humanInputModel.accessToken": "Access token",
  "humanInputModel.agentSuggestedSaveTo":
    "The agent suggested {requested}. This will be saved to {actual} instead.",
  "humanInputModel.apiKey": "API key",
  "humanInputModel.aStrongPasswordWillBe": "A strong password will be generated",
  "humanInputModel.chooseAtLeastMin": "Choose at least {min}.",
  "humanInputModel.chooseAtLeastOptions_one": "Choose at least {count} option.",
  "humanInputModel.chooseAtLeastOptions_other": "Choose at least {count} options.",
  "humanInputModel.chooseMinMax": "Choose {min}–{max}.",
  "humanInputModel.chooseNoMoreThanOptions_one": "Choose no more than {count} option.",
  "humanInputModel.chooseNoMoreThanOptions_other": "Choose no more than {count} options.",
  "humanInputModel.chooseUpToMax": "Choose up to {max}.",
  "humanInputModel.clientId": "Client ID",
  "humanInputModel.clientSecret": "Client secret",
  "humanInputModel.collapse": "Collapse",
  "humanInputModel.deadlinePassed": "deadline passed",
  "humanInputModel.enterAValueForOther": "Enter a value for Other.",
  "humanInputModel.expand": "Expand",
  "humanInputModel.expires": "Expires",
  "humanInputModel.forSite": "For {site}",
  "humanInputModel.generate": "Generate",
  "humanInputModel.hide": "Hide",
  "humanInputModel.inputRequired": "Input required",
  "humanInputModel.inUnderAMinute": "in under a minute",
  "humanInputModel.letTheAgentDecide": "Let the agent decide",
  "humanInputModel.looksLikeExample": "Looks like {example}",
  "humanInputModel.moreBelow": "More below",
  "humanInputModel.note": "Note",
  "humanInputModel.oneTimeCode": "One-time code",
  "humanInputModel.onlyMe": "Only me",
  "humanInputModel.onlyMeDescription":
    "Your private vault. Your agents can reuse it in other chats.",
  "humanInputModel.onlyMeVaultDescription":
    "Your {vault} vault. Your agents can reuse it in other chats.",
  "humanInputModel.newSecretsVaultNeedsSignIn":
    "You save new secrets in {vault}, but it needs to be connected again. Reconnect it, or choose another place here.",
  "humanInputModel.newSecretsVaultNotAvailableHere":
    "You save new secrets in {vault}, but it isn't available in this workspace. Add this workspace on the vault's page, or choose another place here.",
  "humanInputModel.newSecretsVaultNotInChatList":
    "You save new secrets in {vault}, but this chat's own list of vaults leaves it out. Choose another place here.",
  "humanInputModel.newSecretsVaultReadOnly":
    "You save new secrets in {vault}, but it is read-only. Choose another place here.",
  /** Answers a question where several may be picked, with none of them. */
  "humanInputModel.noneOfThese": "None of these",
  "humanInputModel.optional": "Optional",
  "humanInputModel.other": "Other",
  "humanInputModel.password": "Password",
  "humanInputModel.pin": "PIN",
  "humanInputModel.privateVaultName": "Private",
  "humanInputModel.savedToVaultnameItemname": "Saved to {vaultName} › {itemName}",
  "humanInputModel.savesToTheVaultVault": "Saves to the {vault} vault",
  "humanInputModel.savesToTheWorkspaceVault": "Saves to the workspace vault",
  "humanInputModel.savesToThisTask": "Saves to this chat",
  "humanInputModel.savesToYourPrivateVault": "Saves to your private vault",
  "humanInputModel.saveTo": "Save to",
  "humanInputModel.saveToRequested": "Suggested",
  "humanInputModel.sendAnswer": "Send answer",
  "humanInputModel.sendAnswers": "Send answers",
  "humanInputModel.sharedVaultName": "Shared",
  "humanInputModel.show": "Show",
  "humanInputModel.skip": "Skip",
  "humanInputModel.submitting": "Submitting…",
  "humanInputModel.thisDoesnTLookLike":
    "This doesn't look like {looksLike}. You can still send it.",
  "humanInputModel.thisDoesnTMatchThe":
    "This doesn't match the expected format. You can still send it.",
  "humanInputModel.thisQuestionIsRequired": "This question is required.",
  "humanInputModel.thisTask": "this chat",
  "humanInputModel.taskVaultName": "Task",
  "humanInputModel.thisTask2": "This chat",
  "humanInputModel.thisTaskDescription": "Only this chat and the agents it starts can use it.",
  "humanInputModel.thisWorkspace": "this workspace",
  "humanInputModel.thisWorkspace2": "Workspace",
  "humanInputModel.thisWorkspaceDescription":
    "Everyone in this workspace and their agents can use it.",
  "humanInputModel.token": "Token",
  "humanInputModel.undo": "Undo",
  "humanInputModel.username": "Username",
  "humanInputModel.youCanTSaveTo":
    "You can't save to {requested}, so it will be saved to {actual}.",
  "humanInputModel.yourAgentIsDeciding": "Your agent is deciding",
  "humanInputModel.yourLoginForSite": "Your login for {site}",
  "interactiveAnswer.best": "Best",
  "interactiveAnswer.bestInColumn": "Best in its column",
  "interactiveAnswer.cards": "Cards",
  "interactiveAnswer.chartLabel": "{label} for each option",
  "interactiveAnswer.clear": "Clear",
  "interactiveAnswer.continueWithThese": "Continue with these",
  "interactiveAnswer.continueWithThis": "Continue with this",
  "interactiveAnswer.hideSource": "Hide source",
  "interactiveAnswer.invalid": "These options couldn't be shown.",
  "interactiveAnswer.no": "No",
  "interactiveAnswer.noMatches": "No options match these filters.",
  "interactiveAnswer.omitted_one": "{count} more option wasn't shown.",
  "interactiveAnswer.omitted_other": "{count} more options weren't shown.",
  "interactiveAnswer.option": "Option",
  "interactiveAnswer.options": "Options",
  "interactiveAnswer.pickAny": "Pick the ones you want",
  "interactiveAnswer.pickOne": "Pick one",
  "interactiveAnswer.pickUpTo_one": "Pick up to {count}",
  "interactiveAnswer.pickUpTo_other": "Pick up to {count}",
  "interactiveAnswer.select": "Select {title}",
  "interactiveAnswer.selected": "Selected",
  "interactiveAnswer.selectedCount_one": "{count} selected",
  "interactiveAnswer.selectedCount_other": "{count} selected",
  "interactiveAnswer.selectedMax_one": "{count} selected, the most you can pick",
  "interactiveAnswer.selectedMax_other": "{count} selected, the most you can pick",
  "interactiveAnswer.sendFailed": "Couldn't send. Try again.",
  "interactiveAnswer.sent": "Sent",
  "interactiveAnswer.showAll": "Show all",
  "interactiveAnswer.showSource": "Show source",
  "interactiveAnswer.showing": "Showing {shown} of {total}",
  "interactiveAnswer.stopped": "The answer stopped before all options arrived.",
  "interactiveAnswer.table": "Table",
  "interactiveAnswer.viewAs": "View as",
  "interactiveAnswer.writing": "Writing options…",
  "interactiveAnswer.yes": "Yes",
  "secretRefChip.secret": "Secret:",
  "secretRefChip.secretFile": "Secret file:",
  "secretReferenceLabel.secret": "Secret",
  "approvalReach.andMore": "and {more} more",
  "approvalReach.checkWhichConversation": "Check which conversation it is in the chat.",
  "approvalReach.checkWhichEmail": "Check which email it is in the chat.",
  "approvalReach.couldntLoadNames": "Couldn't load: {names}.",
  "approvalReach.couldntLoadTheRecipients": "Couldn't load the recipients.",
  "approvalReach.labelAndMore": "{label}: and {more} more",
  "approvalReach.labelShowLess": "{label}: show less",
  /** Under a row that can approve but leaves something out; pressing it opens the chat. */
  "approvalReach.readTheMessage": "Read the message in the chat",
  "approvalReach.seeWhatItChanges": "See what it changes in the chat",
  "approvalReach.someRecipientsArentShown": "Some recipients aren't shown here.",
  "approvalReach.youChangedThisEmail":
    "You changed this email. Open the chat to read and send your version.",
  "toolActionReview.accessUnavailable": "Access unavailable",
  "toolActionReview.allValues": "all values",
  "toolActionReview.alsoChanges": "Also changes",
  "toolActionReview.and": "and",
  "toolActionReview.approvalNeeded": "Approval needed",
  "toolActionReview.approved": "Approved",
  "toolActionReview.approvedDone": "Approved · done",
  "toolActionReview.approvedRunning": "Approved · running",
  "toolActionReview.approving": "Approving…",
  "toolActionReview.backTo": "Back to",
  "toolActionReview.backToReview": "Back to review",
  "toolActionReview.alsoSets": "Also sets {fields}, shown below as sent.",
  "toolActionReview.changedSinceRequested": "Changed since this was requested",
  "toolActionReview.changedSinceRequestedDetail":
    "It was edited after the agent read it, so allowing this won't apply. Ask the agent to try again.",
  "toolActionReview.changeKind.create": "New",
  "toolActionReview.changeKind.delete": "Removes",
  "toolActionReview.changesTo": "changes to",
  "toolActionReview.blocked": "Blocked",
  "toolActionReview.cancelled": "Cancelled",
  "toolActionReview.couldnTLoadTheseDetails": "Couldn't load these details.",
  "toolActionReview.decline": "Decline",
  "toolActionReview.declined": "Declined",
  "toolActionReview.declining": "Declining…",
  "toolActionReview.detailPages": "Detail pages",
  "toolActionReview.details": "Details",
  "toolActionReview.detailsUnavailable": "Details unavailable",
  "toolActionReview.email": "Email",
  "toolActionReview.conversation": "Conversation",
  "toolActionReview.unreadEmail": "Couldn't read this email",
  "toolActionReview.unreadConversation": "Couldn't read this conversation",
  "toolActionReview.unreadInDetails": "Its ID is in Details.",
  "toolActionReview.expired": "Expired",
  "toolActionReview.edit": "Edit",
  "toolActionReview.edit.done": "Done",
  "toolActionReview.edit.to": "To",
  "toolActionReview.edit.cc": "Cc",
  "toolActionReview.edit.bcc": "Bcc",
  "toolActionReview.edit.subject": "Subject",
  "toolActionReview.edit.body": "Message",
  "toolActionReview.edit.addCcBcc": "Add Cc or Bcc",
  "toolActionReview.edit.changed": "You changed this email. Your version is used when you approve.",
  "toolActionReview.edit.undo": "Undo my changes",
  "toolActionReview.edit.losesFormatting":
    "Your message goes out as plain text, without the formatting it had.",
  "toolActionReview.edit.keepsReference": "Filled in from saved secrets when it runs:",
  "toolActionReview.edit.plainReference":
    "Your text has a reference to a secret that is sent as you see it, not filled in.",
  "toolActionReview.edit.recipientInvalid": "“{value}” isn't an email address.",
  "toolActionReview.edit.noRecipient": "Add at least one recipient.",
  "toolActionReview.edit.subjectTooLong": "The subject is too long.",
  "toolActionReview.edit.messageTooLong": "The message is too long.",
  "toolActionReview.edit.subjectInvalidCharacter":
    "The subject has an invisible character that can't be sent. Delete the text you pasted and type it.",
  "toolActionReview.edit.messageInvalidCharacter":
    "The message has an invisible character that can't be sent. Delete the text you pasted and type it.",
  "toolActionReview.edit.referenceUnknown":
    "A reference to a secret can't be used there. Undo your changes and try again.",
  "toolActionReview.edit.earlier":
    "You changed an earlier version of this email, and those changes didn't go out.",
  "toolActionReview.edit.useMine": "Use my changes",
  "toolActionReview.edit.dismiss": "Dismiss",
  "toolActionReview.edit.detailsAreOriginal":
    "These are the values before your changes. Your version is used when you approve.",
  "toolActionReview.edit.wasEdited": "The email was edited before it was approved.",
  "toolActionReview.unsent.notSent": "Your version of this email wasn't sent",
  "toolActionReview.unsent.notSaved": "Your version of this draft wasn't saved",
  "toolActionReview.unsent.edited":
    "Another version was approved first. This is the one that was approved:",
  "toolActionReview.unsent.original":
    "The agent's version was approved first. This is the one that was approved:",
  "toolActionReview.unsent.declined": "It was declined first.",
  "toolActionReview.unsent.copyMine": "Copy my version",
  "toolActionReview.unsent.close": "Close",
  "toolActionReview.unsent.changed": "It had already been decided, changed or withdrawn.",
  "toolActionReview.failed": "Failed",
  "toolActionReview.hidden": "Hidden",
  "toolActionReview.hiddenfieldsMoreValues": "{hiddenFields} more values",
  "toolActionReview.includes": "Includes",
  "toolActionReview.inDetails": "in details",
  "toolActionReview.itMayHaveRunCheck": "It may have run. Check the result before trying again.",
  "toolActionReview.loadingDetails": "Loading details…",
  "toolActionReview.more": "more",
  "toolActionReview.n1MoreValue": "1 more value",
  "toolActionReview.next": "Next",
  "toolActionReview.no": "No",
  "toolActionReview.none": "None",
  "toolActionReview.noItems": "No items",
  "toolActionReview.itemsOfTotal": "{from}–{to} of {total}",
  // What a card, a chat's step and its history call an email action. {number}
  // is {count} written the reader's way ("1,240").
  "toolActionReview.title.sendEmail": "Send email",
  "toolActionReview.title.sendDraft": "Send draft",
  "toolActionReview.title.createDraft": "Create email draft",
  "toolActionReview.title.updateDraft": "Update email draft",
  "toolActionReview.title.deleteDraft": "Delete email draft",
  "toolActionReview.title.createLabel": "Create label",
  "toolActionReview.title.updateLabel": "Update label",
  "toolActionReview.title.deleteLabel": "Delete label",
  "toolActionReview.title.trashMessages": "Move messages to Trash",
  "toolActionReview.title.trashMessageCount_one": "Move {number} message to Trash",
  "toolActionReview.title.trashMessageCount_other": "Move {number} messages to Trash",
  "toolActionReview.title.trashConversations": "Move conversations to Trash",
  "toolActionReview.title.trashConversationCount_one": "Move {number} conversation to Trash",
  "toolActionReview.title.trashConversationCount_other": "Move {number} conversations to Trash",
  "toolActionReview.title.restoreMessages": "Remove messages from Trash",
  "toolActionReview.title.restoreMessageCount_one": "Remove {number} message from Trash",
  "toolActionReview.title.restoreMessageCount_other": "Remove {number} messages from Trash",
  "toolActionReview.title.restoreConversations": "Remove conversations from Trash",
  "toolActionReview.title.restoreConversationCount_one": "Remove {number} conversation from Trash",
  "toolActionReview.title.restoreConversationCount_other":
    "Remove {number} conversations from Trash",
  "toolActionReview.title.updateMessages": "Update messages",
  "toolActionReview.title.updateMessageCount_one": "Update {number} message",
  "toolActionReview.title.updateMessageCount_other": "Update {number} messages",
  "toolActionReview.title.updateConversations": "Update conversations",
  "toolActionReview.title.updateConversationCount_one": "Update {number} conversation",
  "toolActionReview.title.updateConversationCount_other": "Update {number} conversations",
  "toolActionReview.noLongerValid": "No longer valid",
  "toolActionReview.openLabel": "Open {label}",
  "toolActionReview.outcomeUnknown": "Outcome unknown",
  "toolActionReview.partlyDone": "Partly done",
  "toolActionReview.reason.asksByDefault": "This action asks first by default.",
  "toolActionReview.reason.asksBySetting": "This action is set to Ask first.",
  "toolActionReview.reason.blockedByConflict":
    "Two permission settings conflict, so this action is blocked.",
  "toolActionReview.reason.blockedByDefault": "This action is blocked by default.",
  "toolActionReview.previous": "Previous",
  "toolActionReview.reasonItDidNotRun": "{reason} It did not run.",
  "toolActionReview.showSentValues": "Show the values sent",
  "toolActionReview.hideSentValues": "Hide the values sent",
  /** Opens long text a card cut to a few lines (a value, the consequence). */
  "toolActionReview.showAll": "Show all",
  "toolActionReview.showLess": "Show less",
  "toolActionReview.someOfItRanCheck": "Some of it ran. Check the result before continuing.",
  "toolActionReview.theActionRanButReturned": "The action ran but returned an error.",
  "toolActionReview.onlyTheAccountOwnerCanApprove":
    "Only the person whose own account this runs on can approve it. You can decline it.",
  "toolActionReview.onlyNameCanApprove":
    "Only {name} can approve this, because it runs on their own account. You can decline it.",
  "toolActionReview.onlyYouCanApprove":
    "This runs on your own account, so only you can approve it.",
  "toolActionReview.theDetailsOfThisOlder":
    "The details of this older request couldn't be recovered, so it can't be approved. Decline it to let the agent continue.",
  /** A waiting action this card can only decline, when nothing says why. */
  "toolActionReview.declineOnly": "This action can't be approved here. You can decline it.",
  "toolActionReview.theExactValuesSavedFor":
    "The exact values saved for this action. Passwords and keys stay hidden.",
  "toolActionReview.theToolOrAccountChanged":
    "The tool or account changed after this was prepared, so it did not run.",
  "toolActionReview.thisActionDidNotRun": "This action did not run.",
  "toolActionReview.thisActionDidNotRun2":
    "This action did not run. Ask the agent to prepare it again.",
  "toolActionReview.thisActionDidNotRun3":
    "This action did not run. Reconnect the account, then ask the agent to try again.",
  "toolActionReview.tryAgain": "Try again",
  "toolActionReview.viewAllLocalestringNoun": "View all {localeString} {noun}",
  "toolActionReview.viewLabelPreview": "View {label}: {preview}",
  "toolActionReview.viewTheNoun": "View the {noun}",
  "toolActionReview.yes": "Yes",
  "toolActionReview.yourPermissionSettingsBlockThis": "Your permission settings block this action.",
} as const;
