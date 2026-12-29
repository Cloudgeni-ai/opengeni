import { billingReturnDestination } from "@/lib/billing-return";
import { onConsoleHost } from "@/lib/console-route";
import { parseConsoleSignInSearch } from "@/lib/console-sign-in";
import { EXCEL_ADDIN_PATH } from "@/lib/excel-addin";
import { type NativeSignInSearch, isNativeAppPlatform } from "@/lib/native-sign-in-context";
import { siteAuthSearch } from "@/lib/site-auth";
import {
  CARD_VERIFICATION_RETURN_QUERY,
  DESKTOP_APP_RETURN_PATH,
  OAUTH_SIGN_IN_TO_FINISH_PATH,
} from "@opengeni/contracts";
import { PASSKEY_STEP_UP_HANDOFF_PATH } from "@opengeni/contracts/managed-sign-in-methods";
import { useAppContext } from "@opengeni/react/app/app-context";
import { ProblemPanel } from "@opengeni/react/app/components/common";
import { navigableWorkspaces } from "@opengeni/react/app/lib/managed-self-context";
import {
  type CheckoutOutcome,
  parseCheckoutOutcome,
  siteViewSearch,
} from "@opengeni/react/app/lib/routes";
import {
  type RootWorkspaceSearch,
  parseRootWorkspaceSearch,
  readLastWorkspaceId,
  resolveLandingWorkspaceId,
  workspaceNavigationPreferenceStorageId,
} from "@opengeni/react/app/lib/workspace-navigation-preference";
import { Navigate, createRoute, lazyRouteComponent } from "@tanstack/react-router";
import {
  LazyAccountAuthRoute,
  LazyComposerChromeGalleryRoute,
  LazyConfirmPasskeyRoute,
  LazyConnectAgentRoute,
  LazyConnectContinueRoute,
  LazyConnectReturnPreview,
  LazyConsoleSignInRoute,
  LazyDesktopReturnRoute,
  LazyDevSessionTimelineRoute,
  LazyDeviceRoute,
  LazyEditableArtifactRoute,
  LazyExcelAddinRoute,
  LazyIdentityLinkRoute,
  LazyIntegrationsReturnRoute,
  LazyNativeSignInRoute,
  LazyOnboardingPreviewRoute,
  LazyOwnSubscriptionPlanPreview,
  LazyPersonalSecurityRoute,
  LazyResetPasswordRoute,
  LazyRetainedFileView,
  LazySessionDeepLinkRoute,
  LazySetupAccountRoute,
  LazySharedSessionRoute,
  LazySiteAuthorizeRoute,
  LazySiteViewRoute,
  LazySubscriptionPlansPreview,
  LazyTeamsConnectRoute,
} from "./lazy-pages";
import { rootRoute } from "./root";

export const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: (search: Record<string, unknown>): RootWorkspaceSearch =>
    parseRootWorkspaceSearch(search),
  component: RootIndexRoute,
});

export const sessionDeepLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "sessions/$sessionId",
  component: SessionDeepLink,
});

export const identityLinkRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "identity-links/$linkId",
  validateSearch: (search: Record<string, unknown>): { organization?: string } =>
    typeof search.organization === "string" && /^[0-9a-f-]{36}$/i.test(search.organization)
      ? { organization: search.organization }
      : {},
  component: IdentityLink,
});

// Stripe return target: the billing portal's default return, and checkouts
// made before they defaulted to the checkout-complete page. This top-level
// route forwards the shopper onto their default workspace's organization
// billing (where the balance lives) so the redirect resolves instead of
// hitting the not-found page. A card verification return names its
// organization, and opens that organization's Billing instead.
export const billingReturnRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "billing",
  validateSearch: (
    search: Record<string, unknown>,
  ): { checkout?: CheckoutOutcome; cardAccount?: string } => {
    const checkout = parseCheckoutOutcome(search);
    const cardAccount = search[CARD_VERIFICATION_RETURN_QUERY.account];
    return {
      ...(checkout ? { checkout } : {}),
      ...(typeof cardAccount === "string" && cardAccount ? { cardAccount } : {}),
    };
  },
  component: BillingReturnRoute,
});

// Integration callbacks whose state names no workspace land here (see the API's
// INTEGRATIONS_FALLBACK_PATH); forward them to the current workspace's Plugins.
export const integrationsReturnRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "integrations",
  component: LazyIntegrationsReturnRoute,
});

// Self-hosted device-flow APPROVE page (design 11 §B). Top-level (sibling of
// /billing, NOT workspace-scoped): the agent prints `${origin}/device?user_code=…`
// when it starts an enrollment; the page resolves the owning workspace from the
// code via `lookupDeviceEnrollment`, so no workspace lives in the URL.
// Where an agent's sign-in to the organization MCP server lands: the person
// picks the organization, what the agent can do and where (/v1/mcp OAuth).
export const teamsConnectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "teams/connect",
  component: LazyTeamsConnectRoute,
});

export const connectAgentRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "connect-agent",
  validateSearch: (search: Record<string, unknown>): { request?: string; authorize?: string } => ({
    ...(typeof search.request === "string" && search.request ? { request: search.request } : {}),
    ...(typeof search.authorize === "string" && search.authorize
      ? { authorize: search.authorize }
      : {}),
  }),
  component: ConnectAgent,
});

export const deviceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "device",
  validateSearch: (search: Record<string, unknown>): { user_code?: string } =>
    typeof search.user_code === "string" && search.user_code ? { user_code: search.user_code } : {},
  component: Device,
});

// Password-reset completion page. Top-level and PUBLIC: the emailed link
// (`<PUBLIC_BASE_URL>/reset-password?token=…`) is opened by a signed-out user,
// so `RootRouteComponent` renders this route ahead of the auth gate (see the
// `isPublicAuthRoute` branch there). Only `token` is read from the query.
export const resetPasswordRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "reset-password",
  validateSearch: (search: Record<string, unknown>): { token?: string } =>
    typeof search.token === "string" && search.token ? { token: search.token } : {},
  component: ResetPassword,
});

export const accountDeletionRequestedRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "account-deletion-requested",
  component: lazyRouteComponent(
    () => import("../routes/account-deletion-requested"),
    "AccountDeletionRequested",
  ),
});

// A chat someone shared with a link. PUBLIC, like `/reset-password`: the
// person opening it usually isn't signed in and may have no account.
export const sharedSessionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "share/$shareId",
  component: SharedSession,
});

// How to add the Excel add-in. PUBLIC, like `/reset-password`: agents and
// colleagues send this link to people who may not be signed in.
export const excelAddinRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: EXCEL_ADDIN_PATH.slice(1),
  component: LazyExcelAddinRoute,
});

// Where a sign-in started in the desktop app lands in the person's browser:
// hand them back to the app. PUBLIC, like `/reset-password`.
export const desktopReturnRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: DESKTOP_APP_RETURN_PATH.slice(1),
  component: LazyDesktopReturnRoute,
});

// A sign-in started in the desktop app that came back to a browser signed in
// to no one: the auth gate signs the browser in, then it finishes. NOT public.
export const connectContinueRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: OAUTH_SIGN_IN_TO_FINISH_PATH.slice(1),
  component: LazyConnectContinueRoute,
});

export const setupAccountRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "setup-account",
  component: SetupAccount,
});

export const accountAuthRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "account-auth",
  validateSearch: (
    search: Record<string, unknown>,
  ): { transaction?: string; social?: "complete" | "error" } => ({
    ...(typeof search.transaction === "string" ? { transaction: search.transaction } : {}),
    ...(search.social === "complete" || search.social === "error" ? { social: search.social } : {}),
  }),
  component: AccountAuth,
});

export const personalSecurityRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "settings/security",
  component: LazyPersonalSecurityRoute,
});

// Where the desktop app sends the person's browser to confirm an admin change
// with their passkey, since passkey prompts can't open in the app itself.
export const confirmPasskeyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: PASSKEY_STEP_UP_HANDOFF_PATH.slice(1),
  component: LazyConfirmPasskeyRoute,
});

// Where the Opengeni phone app's sign-in opens in the system auth browser:
// sign in with any web method, then allow the device (code + PKCE).
export const nativeSignInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "native-sign-in",
  validateSearch: (search: Record<string, unknown>): NativeSignInSearch => {
    const text = (key: string) =>
      typeof search[key] === "string" && search[key] ? { [key]: search[key] } : {};
    return {
      ...text("redirect_uri"),
      ...text("code_challenge"),
      ...text("state"),
      ...text("device_name"),
      ...text("relay"),
      ...(isNativeAppPlatform(search.platform) ? { platform: search.platform } : {}),
    };
  },
  component: NativeSignIn,
});

// The Opengeni phone app's in-app viewers for a Site and for a document,
// spreadsheet or presentation: the Site or editor alone, without the web app's
// rail or header (the app draws its own). The app signs its web view in with
// the device session. `?page=` opens an app at one of its pages (a sidebar
// link's path).
export const nativeSiteViewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "native-view/workspaces/$workspaceId/sites/$siteId",
  validateSearch: (search: Record<string, unknown>): { page?: string | undefined } => ({
    page: siteViewSearch(search).page,
  }),
  component: NativeSiteView,
});

export const nativeEditableArtifactViewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "native-view/workspaces/$workspaceId/artifacts/editable/$artifactId",
  component: NativeEditableArtifactView,
});

// A saved file alone (an HTML file shows as its page), for the app's viewer.
export const nativeRetainedFileViewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "native-view/workspaces/$workspaceId/artifacts/files/$artifactId",
  component: NativeRetainedFileView,
});

// Where Opengeni Console, on its own host, sends a signed-out person: sign in
// here if needed, then go back to Console with a one-time code (code + PKCE).
export const consoleSignInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "console-sign-in",
  validateSearch: parseConsoleSignInSearch,
  component: ConsoleSignIn,
});

// Where a published Site's gateway sends a viewer to sign in: confirm the
// Site and account, then hand the gateway a one-time code (code + PKCE).
export const siteAuthorizeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "site-auth/authorize",
  validateSearch: siteAuthSearch,
  component: SiteAuthorize,
});

// DEV-only visual harness for the Session composer chrome stack (queue / goal /
// agents / composer). Public so it needs no live auth or session; omitted from
// production route trees.
export const composerChromeGalleryRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/composer-chrome",
  component: ComposerChromeGallery,
});

export const onboardingPreviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/onboarding",
  component: LazyOnboardingPreviewRoute,
});

export const subscriptionPlansPreviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/subscription-plans",
  component: LazySubscriptionPlansPreview,
});

export const ownSubscriptionPlanPreviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/own-subscription-plan",
  component: LazyOwnSubscriptionPlanPreview,
});

export const connectReturnPreviewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/connect-return",
  component: LazyConnectReturnPreview,
});

// DEV-only: production MessageTimeline replaying deterministic scenarios (native parity reference).
export const devSessionTimelineRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "dev/session-timeline",
  component: LazyDevSessionTimelineRoute,
});

// DEV-only: full-height session column (timeline, status stack, composer) for
// composer-stack screenshots and measurements. Created only in development so
// its fixtures are never emitted into a production build.
export const composerStackPreviewRoute = import.meta.env.DEV
  ? createRoute({
      getParentRoute: () => rootRoute,
      path: "dev/composer-stack",
      component: lazyRouteComponent(
        () => import("@/routes/composer-stack"),
        "ComposerStackPreviewRoute",
      ),
    })
  : null;

// DEV-only component studio. Created only in development so the kit chunk is
// never emitted into a production build.
export const uiKitRoute = import.meta.env.DEV
  ? createRoute({
      getParentRoute: () => rootRoute,
      path: "dev/ui-kit",
      component: lazyRouteComponent(() => import("@/dev/ui-kit"), "UiKitRoute"),
    })
  : null;

function RootIndexRoute() {
  const context = useAppContext();
  const { workspaceId: requestedWorkspaceId } = indexRoute.useSearch();
  const workspaceId = resolveLandingWorkspaceId({
    requestedWorkspaceId,
    rememberedWorkspaceId: readLastWorkspaceId(
      workspaceNavigationPreferenceStorageId(context.accessContext.subjectId),
    ),
    // Never land in a Personal workspace the organization turned off.
    workspaces: navigableWorkspaces(
      context.workspaces,
      context.managedSelfContext,
      requestedWorkspaceId,
    ),
    accessContext: context.accessContext,
  });
  if (!workspaceId) {
    return (
      <ProblemPanel
        title="No workspace access"
        description="You don't have access to any workspace yet."
      />
    );
  }
  return <Navigate to="/workspaces/$workspaceId/sessions" params={{ workspaceId }} replace />;
}

function SessionDeepLink() {
  const { sessionId } = sessionDeepLinkRoute.useParams();
  return <LazySessionDeepLinkRoute sessionId={sessionId} />;
}

function IdentityLink() {
  const { linkId } = identityLinkRoute.useParams();
  const { organization } = identityLinkRoute.useSearch();
  return <LazyIdentityLinkRoute linkId={linkId} organizationId={organization} />;
}

function NativeSiteView() {
  const { workspaceId, siteId } = nativeSiteViewRoute.useParams();
  const { page } = nativeSiteViewRoute.useSearch();
  return (
    <div className="h-dvh w-dvw overflow-hidden bg-og-bg">
      <LazySiteViewRoute
        key={`${workspaceId}:${siteId}`}
        workspaceId={workspaceId}
        siteId={siteId}
        page={page}
        embedded
      />
    </div>
  );
}

function NativeEditableArtifactView() {
  const params = nativeEditableArtifactViewRoute.useParams();
  return (
    <div className="h-dvh w-dvw overflow-hidden bg-og-bg">
      <LazyEditableArtifactRoute {...params} embedded presentationDisplay="slides" />
    </div>
  );
}

function NativeRetainedFileView() {
  const params = nativeRetainedFileViewRoute.useParams();
  return (
    <div className="h-dvh w-dvw overflow-hidden bg-og-bg">
      <LazyRetainedFileView {...params} />
    </div>
  );
}

function ConnectAgent() {
  const { request, authorize } = connectAgentRoute.useSearch();
  return <LazyConnectAgentRoute request={request} authorize={authorize} />;
}

function Device() {
  const { user_code } = deviceRoute.useSearch();
  return <LazyDeviceRoute userCode={user_code} />;
}

function NativeSignIn() {
  const search = nativeSignInRoute.useSearch();
  return <LazyNativeSignInRoute search={search} />;
}

function ConsoleSignIn() {
  const search = consoleSignInRoute.useSearch();
  return <LazyConsoleSignInRoute search={search} />;
}

function SiteAuthorize() {
  const search = siteAuthorizeRoute.useSearch();
  return <LazySiteAuthorizeRoute search={search} />;
}

function ResetPassword() {
  const { token } = resetPasswordRoute.useSearch();
  return <LazyResetPasswordRoute token={token} />;
}

function SharedSession() {
  const { shareId } = sharedSessionRoute.useParams();
  return <LazySharedSessionRoute shareId={shareId} />;
}

function SetupAccount() {
  return <LazySetupAccountRoute />;
}

function AccountAuth() {
  const { transaction, social } = accountAuthRoute.useSearch();
  return <LazyAccountAuthRoute transactionId={transaction} socialOutcome={social} />;
}

function ComposerChromeGallery() {
  return <LazyComposerChromeGalleryRoute />;
}

function BillingReturnRoute() {
  const context = useAppContext();
  const { checkout, cardAccount } = billingReturnRoute.useSearch();
  const destination = billingReturnDestination({
    consoleHost: onConsoleHost(),
    defaultWorkspaceId: context.accessContext.defaultWorkspaceId,
    workspaces: context.workspaces,
    grantedWorkspaceId: context.accessContext.workspaceGrants[0]?.workspaceId,
    accountId: cardAccount,
  });
  if (!destination) {
    return (
      <ProblemPanel
        title="No workspace access"
        description="You don't have access to any workspace yet."
      />
    );
  }
  if (destination.page === "console-usage") {
    return (
      <Navigate
        to="/console/usage"
        search={{ org: destination.org, ...(checkout ? { checkout } : {}) }}
        replace
      />
    );
  }
  return (
    <Navigate
      to="/workspaces/$workspaceId/organization"
      params={{ workspaceId: destination.workspaceId }}
      // Billing, where the balance and this checkout's confirmation show.
      search={{ section: "billing", ...(checkout ? { checkout } : {}) }}
      replace
    />
  );
}
