import { useSimplifiedInterface } from "@opengeni/react/app/lib/simplified-interface";
import { useShowPurchasePrompts } from "@opengeni/react/app/lib/purchase-presentation";
import { modelDisplayName } from "@opengeni/sdk/model-display";
import type { ChatClient } from "@opengeni/sdk";
import { DirectModelProviderForm } from "@/components/direct-model-provider-connection";
import { COMPATIBLE_ENDPOINT_CHOICE } from "@/components/models/organization-compatible-endpoints";
import { pollDeviceAuthorization } from "@opengeni/connect";
import type {
  BillingCheckoutStatus,
  CodexConnectPoll,
  CodexConnectStart,
  OwnSubscriptionPlan,
} from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { ArrowUpRightIcon, KeyRoundIcon, Loader2Icon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { showCodexConnected } from "@/lib/codex-connect-result";

import { CreditAmountPicker } from "@opengeni/react/app/components/credit-amount-picker";
import { CouponRedeem } from "@opengeni/react/app/components/credits/coupon-redeem";
import { ownSubscriptionPlanSentence } from "@opengeni/react/app/components/credits/own-subscription-plan-notice";
import {
  OpenGeniCreditsTile,
  type ModelProviderId,
} from "@opengeni/react/app/components/models/provider-mark";
import {
  ProviderConnectList,
  providerPaymentSummary,
  type ProviderConnectChoice,
} from "@/components/models/provider-connect-list";
import { CelebrationBurst } from "@opengeni/react/app/components/onboarding/celebration-burst";
import { CreditsPrize } from "@opengeni/react/app/components/onboarding/credits-prize";
import { SubscriptionDeviceCodePanel } from "@/components/subscription-device-code-panel";
import { Button } from "@opengeni/react/ui/button";
import { ListRow } from "@opengeni/react/ui/list-row";
import { Input } from "@opengeni/react/ui/input";
import { Label } from "@opengeni/react/ui/label";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { validTopupAmount } from "@opengeni/react/app/lib/format";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { analyticsAction } from "@opengeni/react/ui/analytics-actions";
import { beginModelConnectJourney } from "@opengeni/react/app/lib/integration-connect-analytics";
import { onboardingJourney } from "@/lib/onboarding-analytics";
import {
  checkoutPageReturnUrl,
  planCheckoutReturnUrl,
} from "@opengeni/react/app/lib/credit-checkout";
import {
  applyConnectedModelToNewSessionDraft,
  creditCheckoutSuccessUrl,
  creditsModelForCheckout,
  type ConnectedModelFamily,
} from "@opengeni/react/app/lib/model-access-onboarding";
import type { StartingCreditsOnboarding } from "@/lib/onboarding-starting-credits";
import { formatCreditAmount } from "@opengeni/react/app/lib/onboarding-use-case";
import {
  isRetryableDevicePollError,
  pollSuperGrokDeviceLogin,
} from "@/components/supergrok-device-poll";
import {
  OnboardingPlanOfferCard,
  useOnboardingPlanOffer,
  type OnboardingPlan,
} from "@/components/onboarding-plan-offer";

type ProviderKey = "vercel" | "openrouter" | "opper";

const PROVIDER_KEYS: Record<
  ProviderKey,
  {
    domain: string;
    role: string;
    label: string;
    placeholder: string;
    help: string;
    family: ConnectedModelFamily;
    analytics: "connect_ai_gateway" | "connect_openrouter" | "connect_opper";
  }
> = {
  vercel: {
    domain: "ai-gateway.vercel.sh",
    role: "vercel_ai_gateway",
    label: "Vercel AI Gateway",
    placeholder: "Vercel AI Gateway key",
    help: "Create one in Vercel under AI Gateway, then API keys.",
    family: "vercel_gateway",
    analytics: "connect_ai_gateway",
  },
  openrouter: {
    domain: "openrouter.ai",
    role: "openrouter",
    label: "OpenRouter",
    placeholder: "OpenRouter API key",
    help: "Create one on openrouter.ai under Keys.",
    family: "openrouter",
    analytics: "connect_openrouter",
  },
  opper: {
    domain: "api.opper.ai",
    role: "opper",
    label: "Opper",
    placeholder: "Opper API key",
    help: "Create one at platform.opper.ai under API keys.",
    family: "opper",
    analytics: "connect_opper",
  },
};

/** Names the service in the selection toast; model labels repeat across services. */
const FAMILY_LABELS: Record<ConnectedModelFamily, string> = {
  codex: "Codex",
  supergrok: "SuperGrok",
  vercel_gateway: "Vercel AI Gateway",
  openrouter: "OpenRouter",
  opper: "Opper",
  credits: "Opengeni credits",
  openai: "OpenAI",
  azure_openai: "Azure OpenAI",
  openai_compatible: "Your endpoint",
};

/** Codex does not report its device-code lifetime; OpenAI documents 15 minutes. */
const CODEX_DEVICE_CODE_TTL_MS = 15 * 60 * 1_000;

type DevicePending = {
  kind: "codex" | "supergrok";
  userCode: string;
  verificationUri: string;
};

export type IncludedOnboardingModel = {
  id: string;
  label: string;
  free: boolean;
};

/**
 * First-sign-in product step after the durable organization-name lifecycle.
 * When the organization already holds Opengeni credits (for example the
 * verified-signup trial grant) and new chats default to a credits model,
 * starting to chat on those credits is the primary path: the step shows the
 * balance without promising a particular model. Otherwise, when the deployment includes a default
 * model, starting to chat with it is the primary path. Every connection or
 * purchase is an optional upgrade. Connecting a model updates the
 * actor-private new-chat draft so the next chat preselects that model. Leaving
 * remains available; this does not change the 0348 API.
 *
 * The person here just created the organization, so a subscription (Codex,
 * SuperGrok) connects for everyone in it, and reaches their Personal
 * workspace through the organization. An API key entered here connects to
 * the Personal workspace, so it pays for the next chat right away.
 */
export function ModelAccessOnboardingPanel({
  client,
  organizationId,
  organizationName,
  workspaceId,
  billingMode: configuredBillingMode = "disabled",
  codexEnabled = false,
  supergrokEnabled = false,
  includedModel = null,
  startingCredits = null,
  continueToNextStep = false,
  checkoutReturnPath,
  footer,
  onComplete,
}: {
  client?: ChatClient<OpenGeniBrowserClient>;
  organizationId: string;
  /** The new organization's name, for "Shared with everyone in Acme". */
  organizationName?: string | undefined;
  workspaceId: string;
  billingMode?: "disabled" | "stripe";
  codexEnabled?: boolean;
  supergrokEnabled?: boolean;
  includedModel?: IncludedOnboardingModel | null;
  startingCredits?: StartingCreditsOnboarding | null;
  /**
   * Another onboarding step follows (the developer setup for "Add AI agents to
   * my product"), so the primary action reads Continue instead of naming chat.
   */
  continueToNextStep?: boolean;
  /**
   * Where a checkout started here returns on success (the guided setup of the
   * agent picked before this step), with the same return keys the app
   * confirms the credits or plan from, and the credits model the setup chat
   * starts on (as New session's `?model=&effort=`). New session when absent.
   */
  checkoutReturnPath?: string | undefined;
  /** Shown at the end of the step, such as the organization's name and a way back. */
  footer?: ReactNode;
  onComplete: () => void;
}) {
  const showPurchasePrompts = useShowPurchasePrompts();
  const billingMode = showPurchasePrompts ? configuredBillingMode : "disabled";
  const { simplified, productName } = useSimplifiedInterface();
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<DevicePending | null>(null);
  // A paid plan (Pro) leads where the catalog sells one; buying credits stays
  // one row among the other ways to pay. Starting credits never show it.
  const planOffer = useOnboardingPlanOffer(
    client,
    organizationId,
    billingMode === "stripe" && !startingCredits,
  );
  const [subscribingPlan, setSubscribingPlan] = useState<string | null>(null);
  // Per plan, the key and return URLs of its first attempt, so a retry
  // replays exactly the same checkout request.
  const planCheckouts = useRef(
    new Map<string, { idempotencyKey: string; successUrl: string; cancelUrl: string }>(),
  );
  // The row whose connect step is open: a provider, or buying credits.
  // Undefined until the person opens or closes one. Without a plan to offer,
  // the choice screen opens buying credits, as before.
  const [openChoice, setOpen] = useState<ModelProviderId | "credits" | null | undefined>(undefined);
  const open =
    openChoice !== undefined
      ? openChoice
      : !startingCredits &&
          !includedModel &&
          billingMode === "stripe" &&
          planOffer.loaded &&
          !planOffer.offer
        ? "credits"
        : null;
  // The "Use your own provider account" group, open to its provider rows.
  const [providerAccountsOpen, setProviderAccountsOpen] = useState(false);
  const keyProvider: ProviderKey | null =
    open === "vercel" || open === "openrouter" || open === "opper" ? open : null;
  const connectedModelId = useRef<string | undefined>(undefined);
  const [apiKey, setApiKey] = useState("");
  const [topupAmount, setTopupAmount] = useState("25.00");
  const [selectionRetry, setSelectionRetry] = useState<ConnectedModelFamily | null>(null);
  // Credits a coupon (or a purchase) just added, celebrated in place.
  const [won, setWon] = useState<{
    amountMicros: number;
    balanceMicros: number | null;
    free: boolean;
    celebration: number;
  } | null>(null);
  const cancelled = useRef(false);
  // Set while a connected model is being saved as the next-chat selection.
  const finishing = useRef(false);
  const pollAbort = useRef<AbortController | null>(null);
  const providerKeyOperation = useRef<{
    provider: ProviderKey;
    credential: string;
    operationId: string;
  } | null>(null);

  // A new organization starts on Free, which doesn't include using a
  // connected subscription: its sign-in says which plan does, from the catalog.
  const ownSubscriptionPlan = useOwnSubscriptionPlan(
    codexEnabled || supergrokEnabled ? client : undefined,
    workspaceId,
  );

  // "plan" is the choice screen led by a paid plan. Its view waits for the
  // plan read, so the event names the screen the person actually saw.
  const variant = startingCredits
    ? "credits"
    : includedModel
      ? "included"
      : planOffer.offer
        ? "plan"
        : "choose";
  const variantKnown = variant === "credits" || variant === "included" || planOffer.loaded;
  useEffect(() => {
    if (variantKnown) onboardingJourney().viewed("model_access", variant);
  }, [variant, variantKnown]);

  useEffect(() => {
    cancelled.current = false;
    return () => {
      cancelled.current = true;
      pollAbort.current?.abort();
    };
  }, []);

  function stopDeviceLogin(): void {
    pollAbort.current?.abort();
    pollAbort.current = null;
    setPending(null);
  }

  function leaveOnboarding(): void {
    // Leaving mid-save would complete twice or drop the connected selection.
    if (finishing.current || selectionRetry === "credits") return;
    stopDeviceLogin();
    onboardingJourney().completed(
      "model_access",
      (variant === "choose" || variant === "plan") && !won ? "skipped" : "start_chatting",
    );
    onComplete();
  }

  async function finishWithConnectedModel(
    family: ConnectedModelFamily,
    preferredModelId?: string,
    complete = true,
  ): Promise<boolean> {
    connectedModelId.current = preferredModelId;
    if (client) {
      finishing.current = true;
      try {
        const model = await applyConnectedModelToNewSessionDraft(
          client,
          workspaceId,
          family,
          preferredModelId,
        );
        if (cancelled.current) return false;
        if (model) {
          setSelectionRetry(null);
          if (complete)
            toast.success(
              `${modelDisplayName(model)} (${FAMILY_LABELS[family]}) is selected for your next chat`,
            );
        } else {
          setSelectionRetry(family);
          toast.error(
            family === "credits"
              ? "Credits added. A covered model isn't available yet."
              : "The connection is ready, but its model is not selectable yet",
          );
          return false;
        }
      } catch (error) {
        if (cancelled.current) return false;
        setSelectionRetry(family);
        toast.error(
          family === "credits"
            ? "Credits added. Couldn't prepare your next chat."
            : "Model connected, but your new-chat selection could not be saved",
          {
            description: userErrorText(error),
          },
        );
        return false;
      } finally {
        finishing.current = false;
      }
    }
    if (!complete) return true;
    onboardingJourney().completed("model_access", "connected_model");
    onComplete();
    return true;
  }

  async function retryConnectedModelSelection(): Promise<void> {
    if (!client || busy || !selectionRetry) return;
    setBusy(true);
    try {
      await finishWithConnectedModel(selectionRetry, connectedModelId.current);
    } finally {
      setBusy(false);
    }
  }

  async function startDeviceLogin(kind: DevicePending["kind"]): Promise<void> {
    if (!client || busy || pending) return;
    const label = kind === "codex" ? "Codex" : "xAI";
    const recordOutcome = beginModelConnectJourney(kind, "device_code");
    setBusy(true);
    let begin: () => Promise<{ status: string; plan?: string | null } | null>;
    let verificationUri: string;
    const controller = new AbortController();
    try {
      // Subscriptions connect for the whole organization (its creator is its
      // owner); the Personal workspace uses the organization's accounts.
      if (kind === "codex") {
        const start = await client.requestJson<CodexConnectStart>(
          "POST",
          `/v1/organizations/${organizationId}/codex/connect/start`,
          {},
        );
        verificationUri = start.verificationUri;
        setPending({ kind, userCode: start.userCode, verificationUri });
        begin = () =>
          pollDeviceAuthorization<CodexConnectPoll>({
            poll: () =>
              client.requestJson<CodexConnectPoll>(
                "POST",
                `/v1/organizations/${organizationId}/codex/connect/poll`,
                { state: start.state },
              ),
            expired: { status: "expired" },
            initialIntervalSeconds: Math.max(2, start.intervalSeconds),
            expiresAtMs: Date.now() + CODEX_DEVICE_CODE_TTL_MS,
            signal: controller.signal,
            retryable: isRetryableDevicePollError,
          });
      } else {
        const start = await client.organizationSupergrokConnectStart(organizationId);
        verificationUri = start.verificationUriComplete ?? start.verificationUri;
        setPending({ kind, userCode: start.userCode, verificationUri });
        begin = () =>
          pollSuperGrokDeviceLogin({
            poll: () => client.organizationSupergrokConnectPoll(organizationId, start.state),
            initialIntervalSeconds: start.intervalSeconds,
            expiresAtMs: Date.now() + start.expiresInSeconds * 1_000,
            signal: controller.signal,
          });
      }
    } catch (error) {
      recordOutcome("outcome_unknown");
      setPending(null);
      toast.error(`Couldn't start the ${label} sign-in`, {
        description: userErrorText(error),
      });
      return;
    } finally {
      setBusy(false);
    }
    if (cancelled.current) return;
    pollAbort.current?.abort();
    pollAbort.current = controller;
    window.open(verificationUri, "_blank", "noopener,noreferrer");
    try {
      const result = await begin();
      if (!result || controller.signal.aborted || cancelled.current) return;
      pollAbort.current = null;
      setPending(null);
      if (result.status === "connected") {
        recordOutcome("connected");
        if (kind === "codex")
          showCodexConnected(
            `Codex connected for ${organizationName || "your organization"}`,
            result,
          );
        else toast.success(`SuperGrok connected for ${organizationName || "your organization"}`);
        // Hold the leave buttons until the connected model is the next-chat selection.
        setBusy(true);
        try {
          await finishWithConnectedModel(kind);
        } finally {
          if (!cancelled.current) setBusy(false);
        }
        return;
      }
      recordOutcome(result.status === "denied" ? "denied" : "expired");
      toast.error(
        result.status === "denied"
          ? `${label} login was denied`
          : "The code expired before it was authorized. Try again.",
      );
    } catch (error) {
      recordOutcome(controller.signal.aborted ? "expired" : "outcome_unknown");
      if (controller.signal.aborted || cancelled.current) return;
      pollAbort.current = null;
      setPending(null);
      toast.error(`Couldn't confirm the ${label} sign-in`, {
        description: userErrorText(error),
      });
    }
  }

  async function saveProviderKey(): Promise<void> {
    if (!client || !keyProvider || busy) return;
    const value = apiKey.trim();
    if (!value) {
      toast.error("Enter an API key");
      return;
    }
    const config = PROVIDER_KEYS[keyProvider];
    const priorOperation = providerKeyOperation.current;
    const operationId =
      priorOperation?.provider === keyProvider && priorOperation.credential === value
        ? priorOperation.operationId
        : crypto.randomUUID();
    providerKeyOperation.current = {
      provider: keyProvider,
      credential: value,
      operationId,
    };
    const recordOutcome = beginModelConnectJourney(config.family, "api_key");
    setBusy(true);
    try {
      await client.createConnection(workspaceId, {
        providerDomain: config.domain,
        kind: "api_key",
        subjectId: null,
        credential: { apiKey: value },
        grantedScopes: [],
        metadata: {
          credentialRole: config.role,
          credentialLabel: config.label,
        },
        operationId,
      });
      recordOutcome("connected");
      toast.success(`${config.label} connected`);
      if (await finishWithConnectedModel(config.family)) providerKeyOperation.current = null;
    } catch (error) {
      recordOutcome("outcome_unknown");
      toast.error(`Couldn't connect ${config.label}`, {
        description: userErrorText(error),
      });
    } finally {
      setBusy(false);
    }
  }

  async function buyCredits(): Promise<void> {
    if (!client || busy) return;
    const amountUsd = Number(topupAmount);
    if (!validTopupAmount(topupAmount)) {
      toast.error("Enter $5 to $10,000 using no more than two decimal places");
      return;
    }
    setBusy(true);
    try {
      const session = await client.createBillingCheckout({
        amountUsd,
        accountId: organizationId,
        successUrl: checkoutReturnPath
          ? checkoutPageReturnUrl(
              await checkoutReturnWithModel(client, workspaceId, checkoutReturnPath),
              organizationId,
              "success",
            )
          : creditCheckoutSuccessUrl(
              window.location.origin,
              workspaceId,
              await creditsModelForCheckout(client, workspaceId),
              organizationId,
            ),
        cancelUrl: checkoutCancelUrl(checkoutReturnPath),
      });
      onboardingJourney().completed("model_access", "checkout");
      window.location.assign(session.url);
    } catch (error) {
      toast.error("Checkout failed", { description: userErrorText(error) });
      setBusy(false);
    }
  }

  function toggleRow(row: ModelProviderId | "credits"): void {
    // Opening another provider leaves a device login or key half-entered behind.
    if (busy) return;
    stopDeviceLogin();
    setApiKey("");
    providerKeyOperation.current = null;
    setOpen(open === row ? null : row);
  }

  async function subscribeToPlan(plan: OnboardingPlan): Promise<void> {
    if (!client || busy) return;
    setBusy(true);
    setSubscribingPlan(plan.key);
    try {
      // A return to another agent's setup is another checkout request.
      const requestKey = `${plan.key}\n${checkoutReturnPath ?? ""}`;
      let request = planCheckouts.current.get(requestKey);
      if (!request) {
        request = {
          idempotencyKey: crypto.randomUUID(),
          // The page it returns to (New session with the plan credit's
          // credits model, or the picked agent's setup) confirms the plan
          // once it is active.
          successUrl: planCheckoutReturnUrl(
            checkoutReturnPath
              ? await checkoutReturnWithModel(client, workspaceId, checkoutReturnPath)
              : creditCheckoutSuccessUrl(
                  window.location.origin,
                  workspaceId,
                  await creditsModelForCheckout(client, workspaceId),
                ),
            organizationId,
            plan.key,
          ),
          cancelUrl: checkoutCancelUrl(checkoutReturnPath),
        };
        planCheckouts.current.set(requestKey, request);
      }
      const session = await client.createSubscriptionCheckout({
        accountId: organizationId,
        planKey: plan.key,
        ...request,
      });
      onboardingJourney().completed("model_access", "plan_checkout", plan.key);
      window.location.assign(session.url);
    } catch (error) {
      toast.error("Checkout failed", { description: userErrorText(error) });
      setBusy(false);
      setSubscribingPlan(null);
    }
  }

  const planOfferCard = (quiet: boolean) =>
    planOffer.offer ? (
      <OnboardingPlanOfferCard
        offer={planOffer.offer}
        ownSubscriptions={!simplified && (codexEnabled || supergrokEnabled)}
        busyPlanKey={subscribingPlan}
        disabled={!client || busy || !!pending}
        quiet={quiet}
        onSubscribe={(plan) => void subscribeToPlan(plan)}
      />
    ) : null;

  async function celebrateCheckout(status: BillingCheckoutStatus): Promise<void> {
    setBusy(true);
    setWon((previous) => ({
      amountMicros: status.credit.amountMicros,
      balanceMicros: status.balance?.balanceMicros ?? null,
      free: status.credit.free,
      celebration: (previous?.celebration ?? 0) + 1,
    }));
    try {
      await finishWithConnectedModel("credits", undefined, false);
    } finally {
      if (!cancelled.current) setBusy(false);
    }
  }

  const coupon =
    billingMode === "stripe" ? (
      <CouponRedeem
        client={client}
        accountId={organizationId}
        workspaceId={workspaceId}
        disabled={busy || !!pending}
        onGranted={celebrateCheckout}
      />
    ) : null;

  const validAmount = validTopupAmount(topupAmount);
  const everyone = `For everyone in ${organizationName || "your organization"}`;
  // Credits and plans people already pay for come first; pay-per-token
  // provider accounts (API keys) sit behind one row, all still one click away.
  const subscriptionChoices: ProviderConnectChoice[] = [
    ...(codexEnabled
      ? [
          {
            id: "codex" as const,
            title: "Codex",
            summary: showPurchasePrompts
              ? providerPaymentSummary("codex", "Codex")
              : "Connect your existing ChatGPT plan",
            note: everyone,
          },
        ]
      : []),
    ...(supergrokEnabled
      ? [
          {
            id: "supergrok" as const,
            title: "SuperGrok",
            summary: showPurchasePrompts
              ? providerPaymentSummary("supergrok", "SuperGrok")
              : "Connect your existing SuperGrok plan",
            note: everyone,
          },
        ]
      : []),
  ];
  const providerAccountChoices: ProviderConnectChoice[] = [
    ...(
      [
        ["openai", "OpenAI"],
        ["azure_openai", "Azure OpenAI"],
        ["openrouter", "OpenRouter"],
        ["opper", "Opper"],
        ["vercel", "Vercel AI Gateway"],
      ] as const
    ).map(([id, title]) => ({
      id,
      title,
      summary: showPurchasePrompts
        ? providerPaymentSummary(id, title)
        : `Connect your ${title} account`,
    })),
    // Connected for the organization, so every workspace in it can use it.
    { id: "openai_compatible", ...COMPATIBLE_ENDPOINT_CHOICE },
  ];
  const openProviderAccount = providerAccountChoices.some((choice) => choice.id === open);
  const providerAccountsExpanded = providerAccountsOpen || openProviderAccount;
  /** Opens or closes the provider accounts group; closing it closes the provider open inside. */
  const toggleProviderAccounts = () => {
    if (busy) return;
    if (providerAccountsExpanded && openProviderAccount) toggleRow(open as ModelProviderId);
    setProviderAccountsOpen(!providerAccountsExpanded);
  };

  function devicePanel(kind: DevicePending["kind"]): ReactNode {
    const name = kind === "codex" ? "ChatGPT" : "xAI";
    if (!pending || pending.kind !== kind) {
      return (
        <div className="grid gap-3">
          <p className="m-0 text-xs leading-relaxed text-fg-muted">
            {showPurchasePrompts
              ? kind === "codex"
                ? "Sign in with the ChatGPT account whose plan should pay for new chats."
                : "Sign in with the xAI account whose SuperGrok plan should pay for Grok models."
              : `Sign in with the ${name} account you want to use.`}
          </p>
          {showPurchasePrompts && ownSubscriptionPlan ? (
            <p
              className="m-0 text-xs leading-relaxed text-fg"
              data-testid="own-subscription-plan-note"
            >
              {ownSubscriptionPlanSentence(ownSubscriptionPlan)}
            </p>
          ) : null}
          <Button
            type="button"
            className="w-full sm:w-fit"
            disabled={!client || busy}
            onClick={() => void startDeviceLogin(kind)}
            {...analyticsAction(kind === "codex" ? "connect_codex" : "connect_supergrok")}
          >
            {busy ? <Loader2Icon className="size-4 animate-spin" /> : null}
            Sign in with {name}
          </Button>
        </div>
      );
    }
    return (
      <div className="grid gap-4">
        <SubscriptionDeviceCodePanel
          provider={pending.kind}
          userCode={pending.userCode}
          verificationUri={pending.verificationUri}
          onCopyResult={(copied) =>
            copied
              ? toast.success("Code copied")
              : toast.error("Couldn't copy the code", {
                  description: "Copy it manually instead.",
                })
          }
        />
        <Button
          type="button"
          variant="outline"
          className="w-full sm:w-fit"
          onClick={stopDeviceLogin}
        >
          Cancel
        </Button>
      </div>
    );
  }

  function keyPanel(provider: ProviderKey): ReactNode {
    const config = PROVIDER_KEYS[provider];
    return (
      <div className="grid gap-2">
        <Label htmlFor="onboarding-provider-key">{config.label} API key</Label>
        <Input
          id="onboarding-provider-key"
          type="password"
          autoComplete="off"
          value={apiKey}
          placeholder={config.placeholder}
          onChange={(event) => setApiKey(event.target.value)}
        />
        <p className="m-0 text-xs text-fg-muted">{config.help}</p>
        <Button
          type="button"
          className="mt-1 w-full sm:w-fit"
          disabled={!client || busy || !apiKey.trim()}
          onClick={() => void saveProviderKey()}
          {...analyticsAction(config.analytics)}
        >
          {busy ? <Loader2Icon className="size-4 animate-spin" /> : null} Connect {config.label}
        </Button>
      </div>
    );
  }

  function providerPanel(choice: ProviderConnectChoice): ReactNode {
    if (choice.id === "codex" || choice.id === "supergrok") return devicePanel(choice.id);
    if (
      choice.id === "openai" ||
      choice.id === "azure_openai" ||
      choice.id === "openai_compatible"
    ) {
      const provider = choice.id;
      return (
        <DirectModelProviderForm
          client={client}
          workspaceId={workspaceId}
          organizationId={organizationId}
          provider={provider}
          onBusyChange={setBusy}
          onConnected={async (modelId) => {
            await finishWithConnectedModel(provider, modelId);
          }}
        />
      );
    }
    return choice.id === "vercel" || choice.id === "openrouter" || choice.id === "opper"
      ? keyPanel(choice.id)
      : null;
  }

  const creditsPanel =
    billingMode === "stripe" ? (
      <div className="grid gap-3">
        <CreditAmountPicker
          value={topupAmount}
          onChange={setTopupAmount}
          disabled={busy || !!pending}
        />
        <Button
          type="button"
          className="w-full"
          disabled={!client || busy || !!pending || !validAmount}
          onClick={() => void buyCredits()}
          {...analyticsAction("buy_credits")}
        >
          {busy ? <Loader2Icon className="size-4 animate-spin" /> : null}
          {validAmount
            ? `Add $${Number(topupAmount).toLocaleString("en-US", { maximumFractionDigits: 2 })} in credits`
            : "Add credits"}
          <ArrowUpRightIcon className="size-4" />
        </Button>
        <p className="m-0 text-xs text-fg-subtle">You’ll review your payment in Stripe Checkout.</p>
      </div>
    ) : null;

  const creditsRow = creditsPanel ? (
    <ListRow
      leading={<OpenGeniCreditsTile size="lg" />}
      title={startingCredits || won ? `Buy more ${productName} credits` : `${productName} credits`}
      // Short enough for one line at phone width; the row under it names
      // provider accounts, so "nothing to set up" says the difference.
      meta={["Pay as you go", "Nothing to set up"]}
      indicator="expand"
      expanded={open === "credits"}
      panel={open === "credits" ? creditsPanel : null}
      onOpen={() => toggleRow("credits")}
    />
  ) : null;

  // The simplified interface runs on credits only: where credits can be bought, its setup
  // offers nothing else. Without billing it keeps the usual list, since
  // connecting an account is then the only way to start.
  const creditsOnly = simplified && creditsRow !== null;
  const connectOptions = creditsOnly ? (
    <ProviderConnectList
      label="Ways to pay"
      choices={[]}
      expanded={null}
      onOpen={() => {}}
      leadingRows={creditsRow}
    />
  ) : (
    <ProviderConnectList
      label={showPurchasePrompts ? "Ways to pay" : "Existing accounts"}
      choices={subscriptionChoices}
      expanded={open === "credits" ? null : open}
      panel={providerPanel}
      onOpen={(choice) => toggleRow(choice.id)}
      leadingRows={creditsRow}
      groupRow={
        <ListRow
          leading={<LogoTile size="lg" icon={<KeyRoundIcon className="text-fg" />} />}
          title="Use your own provider account"
          meta={["OpenAI, Azure, OpenRouter and more"]}
          indicator="expand"
          expanded={providerAccountsExpanded}
          onOpen={toggleProviderAccounts}
        />
      }
      groupChoices={providerAccountsExpanded ? providerAccountChoices : []}
    />
  );

  const selectionRetryNotice = selectionRetry ? (
    <div className="mt-6 grid gap-3 rounded-lg border border-border bg-bg p-4" role="alert">
      <div>
        <p className="text-sm font-medium">
          {selectionRetry === "credits" ? "Your credits are ready" : "Your service is connected"}
        </p>
        <p className="mt-1 text-xs leading-relaxed text-fg-muted">
          {selectionRetry === "credits"
            ? "Try again to select a covered model for your next chat."
            : "Its model is not selectable yet. Try again to use it for your next chat."}
        </p>
      </div>
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        onClick={() => void retryConnectedModelSelection()}
      >
        {busy ? <Loader2Icon className="size-4 animate-spin" /> : null}
        Try again
      </Button>
    </div>
  ) : null;

  if (startingCredits || won) {
    const currency = startingCredits?.balance?.currency ?? "usd";
    const startingAmount = startingCredits?.balance
      ? formatCreditAmount(startingCredits.balance.balanceMicros, currency)
      : null;
    const monthlyPlan =
      !won &&
      startingCredits?.balance?.plan?.key === "free" &&
      startingCredits.balance.plan.creditScoped
        ? startingCredits.balance.plan
        : null;
    const monthlyAmount = monthlyPlan
      ? formatCreditAmount(monthlyPlan.creditGrantedMicros, currency)
      : null;
    const wonAmount = won ? formatCreditAmount(won.amountMicros, "usd") : null;
    const heading = won
      ? won.free
        ? `You got ${wonAmount} in free credits`
        : `You added ${wonAmount} in credits`
      : monthlyAmount
        ? `${monthlyAmount} in free credits every month`
        : startingAmount
          ? `You got ${startingAmount} in free credits`
          : "You got free Opengeni credits";
    const prizeMicros = won
      ? won.amountMicros
      : (monthlyPlan?.creditRemainingMicros ?? startingCredits?.balance?.balanceMicros ?? null);
    return (
      <section className="og-page-glow flex min-h-0 flex-1 overflow-y-auto px-4 py-8">
        <CelebrationBurst key={won?.celebration ?? 0} />
        <div className="m-auto w-full max-w-lg rounded-xl border border-border bg-surface p-6 shadow-sm sm:p-8">
          {prizeMicros !== null ? (
            <CreditsPrize
              key={won?.celebration ?? 0}
              amountMicros={prizeMicros}
              currency={won ? "usd" : currency}
              label={
                won
                  ? won.free
                    ? "Coupon redeemed"
                    : "Credits added"
                  : monthlyPlan
                    ? "Monthly Free credit"
                    : "Free credits"
              }
              caption={
                won && won.balanceMicros !== null
                  ? `Your balance is now ${formatCreditAmount(won.balanceMicros, "usd")}`
                  : monthlyPlan
                    ? "Resets monthly · Unused credit doesn't roll over"
                    : `Added to ${organizationName || "your organization"}`
              }
            />
          ) : null}
          <h1
            className={`text-xl font-semibold tracking-tight ${prizeMicros !== null ? "mt-6" : ""}`}
          >
            {heading}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-fg-muted">
            {monthlyPlan
              ? "For the free-credit models. No card or API key needed."
              : "Start chatting. No card or API key needed."}
          </p>
          <Button
            type="button"
            size="lg"
            className="mt-6 w-full"
            disabled={busy || selectionRetry === "credits"}
            onClick={leaveOnboarding}
          >
            {continueToNextStep ? "Continue" : "Start chatting"}
          </Button>
          {coupon ? <div className="mt-3 text-center">{coupon}</div> : null}
          {/* With credits there's no model to connect here; Models in
              Organization settings connects one later. */}
          {selectionRetryNotice}
          {footer}
        </div>
      </section>
    );
  }

  if (includedModel) {
    return (
      <section className="flex min-h-0 flex-1 overflow-y-auto px-4 py-8">
        <div className="m-auto w-full max-w-lg rounded-xl border border-border bg-surface p-6 shadow-sm sm:p-8">
          <h1 className="text-xl font-semibold tracking-tight">
            {includedModel.free ? "Start chatting for free" : "You’re ready to chat"}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-fg-muted">
            {includedModel.free
              ? `${modelDisplayName(includedModel)} is set up and free to use. No card or API key needed.`
              : `${modelDisplayName(includedModel)} is set up and included with this deployment.`}
          </p>
          <Button
            type="button"
            className="mt-6 h-10 w-full"
            disabled={busy}
            onClick={leaveOnboarding}
          >
            {continueToNextStep
              ? "Continue"
              : includedModel.free
                ? "Start chatting for free"
                : "Start chatting"}
          </Button>

          <div className="mt-8 border-t border-border pt-6">
            <h2 className="text-sm font-medium">Want a more capable model? (optional)</h2>
            <p className="mt-1 text-xs leading-relaxed text-fg-muted">
              {planOffer.offer
                ? `Get ${planOffer.offer.primary.label}, or connect a subscription or API key you already have.`
                : `Connect a subscription or API key you already have${billingMode === "stripe" ? ", or add Opengeni credits" : ""}.`}{" "}
              You can also do this later.
            </p>
            {planOffer.offer ? <div className="mt-3">{planOfferCard(true)}</div> : null}
            <div className="mt-3">{connectOptions}</div>
            {selectionRetryNotice}
            {coupon ? <div className="mt-4 text-center">{coupon}</div> : null}
          </div>
          {footer}
        </div>
      </section>
    );
  }

  // Wait for the plan read before choosing what leads, so the step doesn't
  // switch from credits to Pro under the person.
  if (!planOffer.loaded)
    return (
      <section className="flex min-h-0 flex-1 items-center justify-center" role="status">
        <Loader2Icon className="size-5 animate-spin text-fg-subtle" />
        <span className="sr-only">Loading your options</span>
      </section>
    );

  return (
    <section className="flex min-h-0 flex-1 overflow-y-auto px-4 py-8">
      <div className="m-auto w-full max-w-lg rounded-xl border border-border bg-surface p-6 shadow-sm sm:p-8">
        <h1 className="text-xl font-semibold tracking-tight">
          {planOffer.offer
            ? `Start with ${planOffer.offer.primary.label}`
            : creditsOnly
              ? "Add credits to start"
              : "Choose how to power your chats"}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-fg-muted">
          {planOffer.offer
            ? creditsOnly
              ? "Or pay as you go with credits."
              : "Or pay as you go, or use a subscription or provider account you already have."
            : creditsOnly
              ? "Chats are paid with credits as you go. There is nothing else to set up."
              : billingMode === "stripe"
                ? "Opengeni credits are the simplest way to start. You can also use a plan or provider account you already have."
                : "Connect a plan or provider account you already have."}
        </p>

        {planOffer.offer ? <div className="mt-6">{planOfferCard(false)}</div> : null}
        <div className="mt-6">{connectOptions}</div>
        {selectionRetryNotice}
        {coupon ? <div className="mt-4 text-center">{coupon}</div> : null}
        <Button
          type="button"
          variant="ghost"
          className="mt-5 w-full text-fg-muted"
          disabled={busy}
          onClick={leaveOnboarding}
        >
          Skip for now
        </Button>
        {footer}
      </div>
    </section>
  );
}

/**
 * The picked agent's setup URL a checkout returns to, with the credits model
 * New session's return would carry, so the setup chat runs on what was paid for.
 */
async function checkoutReturnWithModel(
  client: ChatClient<OpenGeniBrowserClient>,
  workspaceId: string,
  path: string,
): Promise<string> {
  const url = new URL(path, window.location.origin);
  const model = await creditsModelForCheckout(client, workspaceId);
  if (model) {
    url.searchParams.set("model", model.id);
    url.searchParams.set("effort", model.effort);
  }
  return url.toString();
}

/**
 * A cancelled checkout: the picked agent's setup as it is, the same place
 * Skip for now goes (the organization exists by now, so onboarding won't
 * show again), with no return keys or model; otherwise back where it began.
 */
function checkoutCancelUrl(path: string | undefined): string {
  return path ? new URL(path, window.location.origin).toString() : window.location.href;
}

/** The plan the organization needs before a connected subscription runs, or null. */
function useOwnSubscriptionPlan(
  client: Pick<OpenGeniBrowserClient, "getWorkspaceModelCatalog"> | undefined,
  workspaceId: string,
): OwnSubscriptionPlan | null {
  const [plan, setPlan] = useState<OwnSubscriptionPlan | null>(null);
  useEffect(() => {
    if (!client) return;
    const abort = new AbortController();
    // Any failure, even a client without the read, only leaves the hint out.
    Promise.resolve()
      .then(() => client.getWorkspaceModelCatalog(workspaceId, { signal: abort.signal }))
      .then((catalog) => {
        if (!abort.signal.aborted) setPlan(catalog.ownSubscriptionPlan ?? null);
      })
      // Unknown says nothing; Send still names the plan if it's needed.
      .catch(() => undefined);
    return () => abort.abort();
  }, [client, workspaceId]);
  return plan;
}
