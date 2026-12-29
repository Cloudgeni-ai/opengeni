import { useSimplifiedInterface } from "../../lib/simplified-interface";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import { AlertTriangleIcon } from "lucide-react";
import {
  isMachineTurnedOffMessage,
  machineAccessNeededMessage,
} from "@opengeni/contracts/machine-access";
import { Link } from "../../lib/navigation";
import { useEffect, useRef, useState, type ComponentProps } from "react";
import { Button } from "../../../ui/button";
import type { SessionFailureSummary } from "../../lib/events";
import { detailBeyondHeadline, failedSessionCopy } from "../../lib/failed-session-copy";
import type { FreeCreditGap } from "../../lib/free-credit-gap";
import {
  creditRefusalHeadline,
  isUpgradeRefusal,
  type CreditRefusalKind,
} from "../../../lib/format";
import { t } from "../../lib/console-text";
import { analyticsAction } from "../../../ui/analytics-actions";
import {
  noteTurnFailureAction,
  turnFailureClass,
  turnFailureJourney,
} from "../../lib/turn-failure-analytics";
import type { ConnectableSubscriptions } from "../../lib/deployment-free-model";
import { freeModelConnectRemedy, freeModelDailyLimitReason } from "../../lib/free-model-limit-copy";
import { isCodexUsageLimitFailure } from "../../lib/unavailable-session-model";
import { ContinueAtResetSwitch, type CodexUsageChoice } from "./codex-usage-notice";
import { FailedSessionActions } from "./failed-session-actions";
import { AddCardButton } from "../add-card-button";
import { useShowPurchasePrompts } from "../../lib/purchase-presentation";
import { useOptionalAppContext } from "../../app-context";
import {
  CARD_VERIFIED_EVENT,
  cardVerifiedFromChat,
  SANDBOX_CARD_REQUIRED_CODE,
  takeCardContinue,
  useCardVerificationStatus,
  type CardVerificationClient,
} from "../../lib/card-verification";
import {
  SandboxRecoveryActions,
  type SandboxRecoveryActionsProps,
} from "./sandbox-recovery-actions";

const NO_SUBSCRIPTIONS: ConnectableSubscriptions = { codex: false, supergrok: false };

/** Allow the chat's own machine for it and continue; see `FailedSessionBanner`'s `allowMachine`. */
export type AllowMachineAction = {
  machineName: string;
  /** Resolves to an error to show, or null once the chat is allowed and continuing. */
  onAllow: () => Promise<string | null>;
};

/** Presentation only: admission, billing and retry identity remain with their owners. */
export function FailedSessionBanner({
  failure,
  creditExhausted,
  creditRefusal: stopRefusal,
  freeCreditGap = null,
  onChooseModel,
  workspaceId,
  sessionId,
  canBuyCredits: hasBillingPermission = false,
  onAddCredits,
  canConnectModel = false,
  modelChanged = false,
  canChooseModel = false,
  freeModel = false,
  subscriptions = NO_SUBSCRIPTIONS,
  hasModelPicker,
  actions,
  sandboxRecovery,
  analyticsKey,
  shownInTimeline = false,
  codexUsage,
  allowMachine,
}: {
  failure: SessionFailureSummary;
  /** Stable identity of this failure for the consent-gated recovery journey. */
  analyticsKey?: string | undefined;
  creditExhausted?: boolean | undefined;
  /** The one-fix refusal the last turn ended on (`creditRefusalFromEvents`), if known. */
  creditRefusal?: CreditRefusalKind | null | undefined;
  /** Free credit remains for other models but not this one. */
  freeCreditGap?: FreeCreditGap | null | undefined;
  /** Select a model in the composer; offered for a covered model after a free-credit gap. */
  onChooseModel?: ((modelId: string) => void) | undefined;
  workspaceId?: string | undefined;
  /** The failed chat: a card added from this banner continues it, and only it. */
  sessionId?: string | undefined;
  canBuyCredits?: boolean | undefined;
  /** Opens the add-credits prompt in the chat; without it, Add credits opens billing. */
  onAddCredits?: (() => void) | undefined;
  canConnectModel?: boolean | undefined;
  modelChanged?: boolean | undefined;
  canChooseModel?: boolean | undefined;
  /** The failed turn ran on the deployment's free model (catalog `cost: "free"`). */
  freeModel?: boolean | undefined;
  /** Subscriptions this deployment offers, for the free model's connect remedy. */
  subscriptions?: ConnectableSubscriptions | undefined;
  /**
   * The composer shows a model picker, even while sending or a Retry briefly
   * locks it. Keeps the free model's remedies steady; defaults to `canChooseModel`.
   */
  hasModelPicker?: boolean | undefined;
  actions?: ComponentProps<typeof FailedSessionActions> | undefined;
  sandboxRecovery?:
    | Omit<SandboxRecoveryActionsProps, "structuralFailure" | "children" | "retryActions">
    | undefined;
  /**
   * The timeline above already shows this exact failure in its own row (see
   * `timelineShowsFailure`: a compaction landmark or a usage-limit row). The
   * banner then keeps only its recovery actions instead of a second headline.
   */
  shownInTimeline?: boolean | undefined;
  /**
   * When the ChatGPT/Codex plan is out of usage: say when it resets, with a
   * "Continue at reset" switch in place of Retry.
   */
  codexUsage?: CodexUsageChoice | undefined;
  /**
   * The chat's own machine isn't allowed for it and the person viewing owns
   * it: Allow approves it for this chat and continues. Resolves to an error
   * to show, or null once allowed.
   */
  allowMachine?: AllowMachineAction | undefined;
}) {
  const showPurchasePrompts = useShowPurchasePrompts();
  const canBuyCredits = showPurchasePrompts && hasBillingPermission;
  useTurnFailureJourney(analyticsKey, turnFailureClass(failure, creditExhausted), modelChanged);
  const structuralFailure = Boolean(failure.structuralSandboxFailure);
  const billingFailure = creditExhausted && !structuralFailure;
  const chooseModel = canChooseModel && !structuralFailure;
  const creditGap = billingFailure ? freeCreditGap : null;
  const {
    reason,
    unavailableModel,
    retryUnhelpful,
    detail,
    dailyLimit,
    compaction,
    creditRefusal,
    machineAccess,
  } = failedSessionCopy(
    failure,
    billingFailure,
    modelChanged,
    chooseModel,
    creditGap,
    stopRefusal,
    showPurchasePrompts,
    useSessionUiFeature("refusalAdvice"),
  );
  const machineAllow = machineAccess && !structuralFailure ? allowMachine : undefined;
  // A Free organization without a verified card: Add a card is the one
  // action, and the chat continues once the card is added.
  const cardRequired =
    failure.failureCode === SANDBOX_CARD_REQUIRED_CODE && !structuralFailure && !billingFailure;
  const appContext = useOptionalAppContext();
  const workspaces = appContext?.workspaces ?? [];
  const cardAccountId = cardRequired
    ? (workspaces.find((workspace) => workspace.id === workspaceId)?.accountId ?? null)
    : null;
  const cardVerifiedHere = useContinueAfterCard(
    showPurchasePrompts && cardRequired,
    sessionId,
    failure.failureEventId,
    actions?.onRetry,
  );
  // Once the card is there (added from here, from Billing, or no longer
  // needed) the turn is still failed: Retry takes the place of Add a card.
  const cardStatus = useCardSettled(
    showPurchasePrompts && cardRequired ? appContext?.client : null,
    cardAccountId,
  );
  // This chat's own verified checkout is the card being there, even when the
  // status read fails.
  const cardSettled = cardVerifiedHere ? "verified" : cardStatus;
  // Offer the switch until the composer selects a model that can run. An
  // own-key or API stop has one fix, never another model.
  const switchTo =
    !creditRefusal && creditGap && !creditGap.selectionUsable && chooseModel && onChooseModel
      ? creditGap.covered[0]
      : undefined;
  // The free model's daily allowance is deployment-wide: name it and offer the
  // ways to keep going. Every other model keeps the generic daily-limit copy.
  const freeModelLimit = freeModel && dailyLimit && !structuralFailure;
  const offerCredits = Boolean(workspaceId && canBuyCredits);
  // The simplified interface runs on credits only, so it never offers a provider account.
  const { simplified } = useSimplifiedInterface();
  const offerConnect = Boolean(workspaceId && canConnectModel && !simplified);
  // The customer's own model connection is gone or changed: reconnecting it
  // in Models is the fix (the composer's picker below offers another model).
  const offerReconnect =
    unavailableModel &&
    failure.failureCode === "model_unavailable" &&
    failure.failureOrigin === "customer_provider" &&
    offerConnect &&
    !modelChanged &&
    !structuralFailure &&
    !billingFailure;
  const codexUsageFailure =
    codexUsage && isCodexUsageLimitFailure(failure.failureCode) && !structuralFailure
      ? codexUsage
      : null;
  const headline = codexUsageFailure
    ? `${codexUsageFailure.headline} ${codexUsageFailure.resetText}`
    : machineAllow
      ? isMachineTurnedOffMessage(reason)
        ? t("sessionAdmission.machineOffBody", { machine: machineAllow.machineName })
        : machineAccessNeededMessage(machineAllow.machineName)
      : freeModelLimit
        ? freeModelDailyLimitReason({
            modelChanged,
            canBuyCredits: offerCredits,
            canConnectModel: offerConnect,
            subscriptions,
            canChooseModel: hasModelPicker ?? canChooseModel,
          })
        : showPurchasePrompts && creditRefusal && !offerCredits
          ? // Without billing access the one fix is asking an owner.
            creditRefusalHeadline(t, creditRefusal, false)
          : cardSettled
            ? `${cardSettled === "verified" ? "Card added." : "A card is no longer needed."}${
                actions ? " Retry to continue." : ""
              }`
            : reason;
  // The timeline leaves this failure's text to the banner: keep the recorded
  // text reachable, including where the headline replaced it (Codex usage).
  const shownDetail = detailBeyondHeadline(headline, detail ?? (codexUsageFailure ? reason : null));
  // Retrying the same request on the same model cannot fix a missing model or
  // rejected credentials; a new model can. Billing, access and limit failures
  // keep Retry because their condition can clear.
  const trackedActions = actions && {
    ...actions,
    onRetry: () => {
      noteTurnFailureAction("retry");
      return actions.onRetry();
    },
  };
  // Retry would only hit the same limit: the switch runs the turn again
  // once the limit resets. Another model from the picker continues at once.
  const retryActions = machineAllow ? (
    <AllowMachineButton action={machineAllow} />
  ) : offerReconnect && workspaceId ? (
    <ConnectModelLink workspaceId={workspaceId} label="Reconnect" />
  ) : cardRequired && cardSettled ? (
    trackedActions ? (
      <FailedSessionActions {...trackedActions} />
    ) : null
  ) : cardRequired ? (
    showPurchasePrompts ? (
      <AddCardButton
        client={appContext?.client}
        accountId={cardAccountId}
        continues={
          sessionId ? { sessionId, by: "retry", failureEventId: failure.failureEventId } : undefined
        }
      />
    ) : null
  ) : codexUsageFailure ? (
    <>
      <ContinueAtResetSwitch {...codexUsageFailure} />
      {codexUsageFailure.error ? (
        <p role="alert" className="order-last basis-full text-xs text-og-fg-muted">
          {codexUsageFailure.error}
        </p>
      ) : null}
    </>
  ) : trackedActions &&
    !failure.safetyRefusal &&
    failure.failureCode !== "knowledge_learning_scope_changed" &&
    (!(unavailableModel || retryUnhelpful) || modelChanged || actions.retryInput) ? (
    <FailedSessionActions {...trackedActions} />
  ) : null;
  // Only these failure kinds have a purpose-built timeline row to step back for.
  if (
    shownInTimeline &&
    (compaction || failure.failureCode === "allowance_exhausted") &&
    !structuralFailure
  ) {
    const recovery = sandboxRecovery ? (
      <SandboxRecoveryActions
        {...sandboxRecovery}
        structuralFailure={false}
        retryActions={retryActions}
      >
        {retryActions}
      </SandboxRecoveryActions>
    ) : (
      retryActions
    );
    return recovery ? (
      <div
        data-testid="failed-session-recovery"
        className="mx-auto mb-2 flex w-full max-w-3xl flex-wrap justify-center gap-2 px-4 text-sm text-og-fg-muted sm:px-6"
      >
        {recovery}
      </div>
    ) : null;
  }
  return (
    <div className="mx-auto mb-2 w-full max-w-3xl px-4 pt-4 sm:px-6">
      <div
        data-testid="failed-session-banner"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-og-fg-muted"
      >
        {/* The icon flows with the text so a wrapped headline never strands it. */}
        <span className="min-w-0 break-words">
          <AlertTriangleIcon
            aria-hidden="true"
            className="mr-2 inline-block size-3.5 align-[-0.125rem]"
          />
          {headline}
        </span>
        {shownDetail ? (
          <details className="group min-w-0 max-w-full text-xs open:basis-full">
            <summary className="cursor-pointer select-none text-og-fg-subtle hover:text-og-fg-muted">
              Details
            </summary>
            <p className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-og-mono text-og-2xs text-og-fg-muted">
              {shownDetail}
            </p>
          </details>
        ) : null}
        {freeModelLimit && !modelChanged && workspaceId ? (
          <>
            {offerCredits ? (
              <BuyCreditsLink
                workspaceId={workspaceId}
                primary={!offerConnect}
                onAddCredits={onAddCredits}
              />
            ) : null}
            {offerConnect ? (
              <ConnectModelLink
                workspaceId={workspaceId}
                label={freeModelConnectRemedy(subscriptions).linkLabel}
              />
            ) : null}
          </>
        ) : null}
        {billingFailure ? (
          isUpgradeRefusal(creditRefusal) ? (
            workspaceId && canBuyCredits ? (
              <UpgradeLink workspaceId={workspaceId} />
            ) : null
          ) : creditRefusal ? (
            workspaceId && canBuyCredits ? (
              <BuyCreditsLink workspaceId={workspaceId} primary onAddCredits={onAddCredits} />
            ) : null
          ) : switchTo ? (
            <>
              <Button
                type="button"
                size="sm"
                // The composer's model change reports the switch_model step.
                onClick={() => onChooseModel!(switchTo.id)}
              >
                Use {switchTo.label}
              </Button>
              {workspaceId && canBuyCredits ? (
                <BuyCreditsLink
                  workspaceId={workspaceId}
                  primary={false}
                  onAddCredits={onAddCredits}
                />
              ) : null}
            </>
          ) : workspaceId && canBuyCredits ? (
            <BuyCreditsLink workspaceId={workspaceId} primary onAddCredits={onAddCredits} />
          ) : workspaceId && offerConnect ? (
            <ConnectModelLink workspaceId={workspaceId} label="Use your own provider account" />
          ) : null
        ) : sandboxRecovery ? (
          <SandboxRecoveryActions
            {...sandboxRecovery}
            structuralFailure={structuralFailure}
            retryActions={retryActions}
          >
            {!structuralFailure ? retryActions : null}
          </SandboxRecoveryActions>
        ) : !structuralFailure ? (
          retryActions
        ) : null}
      </div>
    </div>
  );
}

/**
 * Retries the refused turn once, after the card checkout this chat started
 * (from this banner, for this failure) returned verified. A card verified
 * from Billing, from another chat, or for the chat's refused step (which
 * sends a message instead) retries nothing here. Returns whether a checkout
 * from this chat returned verified.
 */
function useContinueAfterCard(
  cardRequired: boolean,
  sessionId: string | undefined,
  failureEventId: string | null | undefined,
  onRetry: (() => Promise<boolean>) | undefined,
): boolean {
  const retry = useRef(onRetry);
  retry.current = onRetry;
  const [verifiedHere, setVerifiedHere] = useState(false);
  useEffect(() => {
    if (!cardRequired || !sessionId) return;
    const continueIfVerified = () => {
      if (cardVerifiedFromChat(sessionId)) setVerifiedHere(true);
      if (retry.current && takeCardContinue(sessionId, failureEventId)) void retry.current();
    };
    continueIfVerified();
    window.addEventListener(CARD_VERIFIED_EVENT, continueIfVerified);
    return () => window.removeEventListener(CARD_VERIFIED_EVENT, continueIfVerified);
  }, [cardRequired, sessionId, failureEventId]);
  return verifiedHere;
}

/**
 * Whether the organization has its card by now (verified, or no longer
 * needed), read again whenever this page hears one was verified.
 */
function useCardSettled(
  client: CardVerificationClient | null | undefined,
  accountId: string | null,
): "verified" | "not_needed" | null {
  // Shared with the banner's own Add a card. A read that fails leaves what
  // was known: Add a card stays, and setup explains a refusal.
  const { status } = useCardVerificationStatus(client, accountId);
  if (!status) return null;
  return status.verified ? "verified" : status.required ? null : "not_needed";
}

/** The banner's one unblocking action is the primary; next to Connect it is the outline. */
function BuyCreditsLink({
  workspaceId,
  primary,
  onAddCredits,
}: {
  workspaceId: string;
  primary: boolean;
  onAddCredits?: (() => void) | undefined;
}) {
  if (onAddCredits) {
    return (
      <Button
        type="button"
        size="sm"
        variant={primary ? "default" : "outline"}
        onClick={() => {
          noteTurnFailureAction("buy_credits");
          onAddCredits();
        }}
        {...analyticsAction("buy_credits")}
      >
        Add credits
      </Button>
    );
  }
  return (
    <Button asChild size="sm" variant={primary ? "default" : "outline"}>
      <Link
        to="/workspaces/$workspaceId/organization"
        params={{ workspaceId }}
        search={{ section: "billing" }}
        onClick={() => noteTurnFailureAction("buy_credits")}
        {...analyticsAction("buy_credits")}
      >
        Add credits
      </Link>
    </Button>
  );
}

/** The one way forward when the chat's own machine isn't allowed for it. */
function AllowMachineButton({ action }: { action: AllowMachineAction }) {
  const pending = useRef(false);
  const [allowing, setAllowing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function allow() {
    if (pending.current) return;
    pending.current = true;
    setAllowing(true);
    setError(null);
    try {
      setError(await action.onAllow());
    } catch {
      setError("Couldn’t allow the machine for this chat. Try again.");
    } finally {
      pending.current = false;
      setAllowing(false);
    }
  }
  return (
    <>
      <Button
        type="button"
        size="sm"
        disabled={allowing}
        aria-busy={allowing}
        onClick={() => {
          noteTurnFailureAction("allow_machine");
          void allow();
        }}
      >
        {allowing ? "Allowing…" : "Allow for this chat"}
      </Button>
      {error ? (
        <p role="alert" className="order-last basis-full text-xs text-og-fg-muted">
          {error}
        </p>
      ) : null}
    </>
  );
}

function UpgradeLink({ workspaceId }: { workspaceId: string }) {
  return (
    <Button asChild size="sm">
      <Link
        to="/workspaces/$workspaceId/organization"
        params={{ workspaceId }}
        search={{ section: "billing" }}
        onClick={() => noteTurnFailureAction("upgrade_plan")}
        {...analyticsAction("upgrade_plan")}
      >
        Upgrade to Pro
      </Link>
    </Button>
  );
}

function ConnectModelLink({ workspaceId, label }: { workspaceId: string; label: string }) {
  return (
    <Button asChild size="sm">
      <Link
        to="/workspaces/$workspaceId/organization"
        params={{ workspaceId }}
        search={{ section: "models", workspace: workspaceId }}
        onClick={() => noteTurnFailureAction("connect_model")}
        {...analyticsAction("connect_model")}
      >
        {label}
      </Link>
    </Button>
  );
}

/** Report the banner's failure once and the person's first next step. */
function useTurnFailureJourney(
  key: string | undefined,
  failureClass: ReturnType<typeof turnFailureClass>,
  modelChanged: boolean,
) {
  useEffect(() => {
    if (!key) return;
    const journey = turnFailureJourney();
    journey.viewed(key, failureClass);
    return () => journey.dismissed(key);
  }, [key, failureClass]);
  // Choosing another model in the composer is a recovery step of its own.
  const previousModelChanged = useRef(modelChanged);
  useEffect(() => {
    if (modelChanged && !previousModelChanged.current) noteTurnFailureAction("switch_model");
    previousModelChanged.current = modelChanged;
  }, [modelChanged]);
}
