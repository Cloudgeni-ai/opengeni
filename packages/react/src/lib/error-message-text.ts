import { describeErrorMessage, type ErrorMessageId } from "@opengeni/sdk";
import type { OpenGeniText } from "../messages/runtime";

/** The catalog key of each sentence `describeErrorMessage` names. */
const ERROR_MESSAGE_KEYS = {
  requestNotCompleted: "errorMessage.requestNotCompleted",
  notConfirmed: "errorMessage.notConfirmed",
  serviceUpdating: "errorMessage.serviceUpdating",
  privateConversationsUnavailable: "errorMessage.privateConversationsUnavailable",
  siteNotAvailableForViewer: "errorMessage.siteNotAvailableForViewer",
  siteUsageLimitReached: "errorMessage.siteUsageLimitReached",
  siteBusy: "errorMessage.siteBusy",
  sitePausedForVisitors: "errorMessage.sitePausedForVisitors",
  usageLimitReached: "errorMessage.usageLimitReached",
  organizationFullAskOwner: "errorMessage.organizationFullAskOwner",
  askOwnerAboutPlan: "errorMessage.askOwnerAboutPlan",
  askOwnerToUpgradeToPlan: "errorMessage.askOwnerToUpgradeToPlan",
  seatLimitReached: "errorMessage.seatLimitReached",
  talkToUsAboutPlan: "errorMessage.talkToUsAboutPlan",
  upgradeToPlanForSeats: "errorMessage.upgradeToPlanForSeats",
  conversationListChanged: "errorMessage.conversationListChanged",
  signIn: "errorMessage.signIn",
  subscriptionsAppsOnly: "errorMessage.subscriptionsAppsOnly",
  personalWorkspacesOff: "errorMessage.personalWorkspacesOff",
  approvalNeedsAccountOwner: "errorMessage.approvalNeedsAccountOwner",
  organizationCannotRunAgents: "errorMessage.organizationCannotRunAgents",
  noPermission: "errorMessage.noPermission",
  itemUnavailable: "errorMessage.itemUnavailable",
  apiCreditsRequired: "errorMessage.apiCreditsRequired",
  upgradeForOwnKey: "errorMessage.upgradeForOwnKey",
  addCreditsForOwnKey: "errorMessage.addCreditsForOwnKey",
  upgradeForOwnSubscription: "errorMessage.upgradeForOwnSubscription",
  notEnoughCredits: "errorMessage.notEnoughCredits",
  tooManyRequests: "errorMessage.tooManyRequests",
  requestUnavailable: "errorMessage.requestUnavailable",
  conflict: "errorMessage.conflict",
  notAccepted: "errorMessage.notAccepted",
  connectionFailed: "errorMessage.connectionFailed",
  serviceTemporarilyUnavailable: "errorMessage.serviceTemporarilyUnavailable",
  serviceUnavailable: "errorMessage.serviceUnavailable",
  attachmentsRequireHttps: "errorMessage.attachmentsRequireHttps",
  attachmentsRequireSecureCrypto: "errorMessage.attachmentsRequireSecureCrypto",
  pageOutOfDate: "errorMessage.pageOutOfDate",
  liveConnectionLost: "errorMessage.liveConnectionLost",
} as const satisfies Record<ErrorMessageId, string>;

type UntypedText = (key: string, params?: Record<string, string>) => string;

/**
 * `formatErrorMessage` in the host's words: the same sentence, read from the
 * message catalog (`errorMessage.*`), so English stays exactly the SDK's copy.
 * `fallback` replaces the generic "could not be completed" sentence only.
 */
export function errorMessageText(t: OpenGeniText, error: unknown, fallback?: string): string {
  const text = t as unknown as UntypedText;
  const described = describeErrorMessage(error);
  const message = described.id
    ? text(ERROR_MESSAGE_KEYS[described.id], described.values)
    : (fallback ?? t("errorMessage.requestNotCompleted"));
  return described.reference
    ? t("lib.format.messageReferenceCorrelationid", {
        message,
        correlationId: described.reference,
      })
    : message;
}
