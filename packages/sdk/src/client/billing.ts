import type {
  BillingAlertSettings,
  ListBillingCreditNotificationsResponse,
  UpdateBillingAlertSettingsRequest,
} from "@opengeni/contracts/billing-credit-notifications";
import type { BillingCreditDailySpend } from "@opengeni/contracts/billing-credit-spend";
import type {
  BillingAutoTopUpSettings,
  BillingCardVerificationStatus,
  BillingCheckoutStatus,
  BillingEntitlementsResponse,
  BillingSubscriptionCatalog,
  BillingSubscriptionChange,
  BillingSummary,
  BillingUsageResponse,
  CancelBillingSubscriptionRequest,
  ChangeBillingSubscriptionRequest,
  ConfirmBillingCardVerificationRequest,
  CreateBillingAutoTopUpSetupSessionRequest,
  CreateBillingAutoTopUpSetupSessionResponse,
  CreateBillingCardVerificationSessionRequest,
  CreateBillingCardVerificationSessionResponse,
  CreateBillingPortalRequest,
  CreateBillingPortalResponse,
  CreateCheckoutRequest,
  CreateCheckoutResponse,
  CreateSubscriptionCheckoutRequest,
  CreateSubscriptionCheckoutResponse,
  ListBillingReceiptsQuery,
  ListBillingReceiptsResponse,
  UpdateBillingAutoTopUpRequest,
} from "../types";
import { BackgroundCommandsApi } from "./background-commands";
import type { OpenGeniRequestOptions } from "./options";

/** Balance, usage, plans, checkout, receipts and credit notifications. @internal */
export class BillingApi extends BackgroundCommandsApi {
  async getBillingAlertSettings(
    options: { accountId?: string } = {},
  ): Promise<BillingAlertSettings> {
    return this.requestJson("GET", "/v1/billing/alerts", undefined, options);
  }

  async updateBillingAlertSettings(
    request: UpdateBillingAlertSettingsRequest,
  ): Promise<BillingAlertSettings> {
    return this.requestJson("PUT", "/v1/billing/alerts", request);
  }

  async listBillingCreditNotifications(
    options: { accountId?: string } = {},
  ): Promise<ListBillingCreditNotificationsResponse> {
    return this.requestJson("GET", "/v1/billing/notifications", undefined, options);
  }

  /** Credits spent per UTC day (at most 31), counted like spending notices count them. */
  async getBillingCreditDailySpend(
    options: { accountId?: string; from: string; to: string; hourEndingAt?: string },
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<BillingCreditDailySpend> {
    return await this.requestJson(
      "GET",
      "/v1/billing/credit-spend",
      undefined,
      {
        ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
        from: options.from,
        to: options.to,
        ...(options.hourEndingAt !== undefined ? { hourEndingAt: options.hourEndingAt } : {}),
      },
      requestOptions,
    );
  }

  async markBillingCreditNotificationRead(
    notificationId: string,
    options: { accountId?: string } = {},
  ): Promise<{ ok: boolean }> {
    return this.requestJson(
      "POST",
      `/v1/billing/notifications/${encodeURIComponent(notificationId)}/read`,
      undefined,
      options,
    );
  }

  /** Dismisses the notice for the signed-in person, with earlier notices of its kind and the earlier blocking notices it resolved. */
  async dismissBillingCreditNotification(
    notificationId: string,
    options: { accountId?: string } = {},
  ): Promise<{ ok: boolean }> {
    return this.requestJson(
      "POST",
      `/v1/billing/notifications/${encodeURIComponent(notificationId)}/dismiss`,
      undefined,
      options,
    );
  }

  async getBilling(options: { accountId?: string } = {}): Promise<BillingSummary> {
    return await this.requestJson<BillingSummary>("GET", "/v1/billing", undefined, {
      ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
    });
  }

  async getOrganizationUsageSummary(
    options: {
      accountId: string;
      period?: import("@opengeni/contracts").OrganizationUsagePeriod;
    },
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<import("@opengeni/contracts").OrganizationUsageSummary> {
    return await this.requestJson(
      "GET",
      "/v1/billing/usage-summary",
      undefined,
      {
        accountId: options.accountId,
        period: options.period ?? "month",
      },
      requestOptions,
    );
  }

  async getOrganizationModelUsage(
    options: {
      accountId: string;
      period?: import("@opengeni/contracts").OrganizationUsagePeriod;
      afterWorkspaceId?: string;
    },
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<import("@opengeni/contracts/organization-model-usage").OrganizationModelUsage> {
    return await this.requestJson(
      "GET",
      "/v1/billing/usage-models",
      undefined,
      {
        accountId: options.accountId,
        period: options.period ?? "month",
        ...(options.afterWorkspaceId ? { afterWorkspaceId: options.afterWorkspaceId } : {}),
      },
      requestOptions,
    );
  }

  async getOrganizationUsageWorkspacePage(
    options: {
      accountId: string;
      period?: import("@opengeni/contracts").OrganizationUsagePeriod;
      until: string;
      afterWorkspaceId?: string;
    },
    requestOptions: OpenGeniRequestOptions = {},
  ): Promise<import("@opengeni/contracts").OrganizationUsageWorkspacePage> {
    return await this.requestJson(
      "GET",
      "/v1/billing/usage-workspaces",
      undefined,
      {
        accountId: options.accountId,
        period: options.period ?? "month",
        until: options.until,
        ...(options.afterWorkspaceId ? { afterWorkspaceId: options.afterWorkspaceId } : {}),
      },
      requestOptions,
    );
  }

  async getBillingUsage(
    options: { accountId?: string; workspaceId?: string } = {},
  ): Promise<BillingUsageResponse> {
    return await this.requestJson<BillingUsageResponse>("GET", "/v1/billing/usage", undefined, {
      ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
      ...(options.workspaceId !== undefined ? { workspaceId: options.workspaceId } : {}),
    });
  }

  async getBillingEntitlements(
    options: { accountId?: string } = {},
  ): Promise<BillingEntitlementsResponse> {
    return await this.requestJson<BillingEntitlementsResponse>(
      "GET",
      "/v1/billing/entitlements",
      undefined,
      {
        ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
      },
    );
  }

  /** Start a Stripe checkout for prepaid credits. */
  async createBillingCheckout(request: CreateCheckoutRequest): Promise<CreateCheckoutResponse> {
    return await this.requestJson<CreateCheckoutResponse>("POST", "/v1/billing/checkout", request);
  }

  /**
   * Where one checkout stands, and whether its credits reached the balance.
   * Poll it after the customer returns from Stripe Checkout.
   */
  async getBillingCheckout(
    checkoutSessionId: string,
    options: { accountId?: string; signal?: AbortSignal } = {},
  ): Promise<BillingCheckoutStatus> {
    return await this.requestJson(
      "GET",
      `/v1/billing/checkout/${encodeURIComponent(checkoutSessionId)}`,
      undefined,
      {
        ...(options.accountId !== undefined ? { accountId: options.accountId } : {}),
      },
      options.signal ? { signal: options.signal } : {},
    );
  }

  /** Open Stripe's hosted portal for invoices and payment information. */
  async createBillingPortalSession(
    request: CreateBillingPortalRequest = {},
  ): Promise<CreateBillingPortalResponse> {
    return await this.requestJson<CreateBillingPortalResponse>(
      "POST",
      "/v1/billing/portal",
      request,
    );
  }

  /**
   * The organization's payments, newest first, each with its Stripe receipt or
   * invoice: plan invoices, credit purchases and automatic top-ups. Pass the
   * returned nextCursor to read older payments.
   */
  async listBillingReceipts(
    query: ListBillingReceiptsQuery = {},
    options: { signal?: AbortSignal } = {},
  ): Promise<ListBillingReceiptsResponse> {
    return await this.requestJson<ListBillingReceiptsResponse>(
      "GET",
      "/v1/billing/receipts",
      undefined,
      {
        ...(query.accountId !== undefined ? { accountId: query.accountId } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        ...(query.limit !== undefined ? { limit: String(query.limit) } : {}),
      },
      options.signal ? { signal: options.signal } : {},
    );
  }

  /** Current runtime catalog, USD prices, self-service availability and plan balance. */
  async getBillingSubscriptionPlans(
    options: { accountId?: string } = {},
  ): Promise<BillingSubscriptionCatalog> {
    return await this.requestJson("GET", "/v1/billing/subscription/plans", undefined, options);
  }

  async getBillingAutoTopUp(
    options: { accountId?: string } = {},
  ): Promise<BillingAutoTopUpSettings> {
    return await this.requestJson("GET", "/v1/billing/auto-top-up", undefined, options);
  }

  /** Owner-only. enabled:true explicitly consents to recurring off-session threshold charges. */
  async updateBillingAutoTopUp(
    request: UpdateBillingAutoTopUpRequest,
  ): Promise<BillingAutoTopUpSettings> {
    return await this.requestJson("PUT", "/v1/billing/auto-top-up", request);
  }

  async createBillingAutoTopUpSetupSession(
    request: CreateBillingAutoTopUpSetupSessionRequest,
  ): Promise<CreateBillingAutoTopUpSetupSessionResponse> {
    return await this.requestJson("POST", "/v1/billing/auto-top-up/setup", request);
  }

  /** Whether the organization needs a verified card for sandboxes and Free credit. */
  async getBillingCardVerification(
    options: { accountId?: string } = {},
  ): Promise<BillingCardVerificationStatus> {
    return await this.requestJson("GET", "/v1/billing/card-verification", undefined, options);
  }

  /** Owner-only. A Stripe Checkout session that saves and verifies a card; no charge. */
  async createBillingCardVerificationSession(
    request: CreateBillingCardVerificationSessionRequest,
  ): Promise<CreateBillingCardVerificationSessionResponse> {
    return await this.requestJson("POST", "/v1/billing/card-verification/setup", request);
  }

  /** Records the card of a completed card verification checkout session. */
  async confirmBillingCardVerification(
    request: ConfirmBillingCardVerificationRequest,
  ): Promise<BillingCardVerificationStatus> {
    return await this.requestJson("POST", "/v1/billing/card-verification/confirm", request);
  }

  async createSubscriptionCheckout(
    request: CreateSubscriptionCheckoutRequest,
  ): Promise<CreateSubscriptionCheckoutResponse> {
    return await this.requestJson("POST", "/v1/billing/subscription/checkout", request);
  }

  /** Charge immediately, reset the monthly anchor and replace plan credit after payment. */
  async upgradeBillingSubscription(
    request: ChangeBillingSubscriptionRequest,
  ): Promise<BillingSubscriptionChange> {
    return await this.requestJson("POST", "/v1/billing/subscription/upgrade", request);
  }

  /** Schedule a lower-priced plan at the end of the already-paid period. */
  async changeBillingSubscription(
    request: ChangeBillingSubscriptionRequest,
  ): Promise<BillingSubscriptionChange> {
    return await this.requestJson("POST", "/v1/billing/subscription/change", request);
  }

  async cancelBillingSubscription(
    request: CancelBillingSubscriptionRequest,
  ): Promise<BillingSubscriptionChange> {
    return await this.requestJson("POST", "/v1/billing/subscription/cancel", request);
  }

  async createSubscriptionPortalSession(
    request: CreateBillingPortalRequest = {},
  ): Promise<CreateBillingPortalResponse> {
    return await this.requestJson("POST", "/v1/billing/subscription/portal", request);
  }
}
