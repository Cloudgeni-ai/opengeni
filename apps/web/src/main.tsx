// Before anything renders or parses: the page's content hosting and Zod's JIT.
import "./lib/content-security-boot";
import "./lib/crypto-random-uuid";
// Must evaluate before ./App creates the router from the current URL.
import { phoneAppContext } from "./lib/phone-app-context-boot";
import "./lib/signup-attribution-boot";
import "./lib/checkout-return-boot";
import "./lib/console-host-boot";
import "./lib/simplified-interface-landing-boot";
// Backs the shared session UI with this app's router and API helpers.
import "./app-host";
import { AppearanceProvider } from "@opengeni/react/app/lib/appearance";
import { loadAppearanceFonts, preloadSavedAppearanceFonts } from "./lib/appearance-fonts";
import { PurchasePresentationProvider } from "@opengeni/react/app/lib/purchase-presentation";
import { SimplifiedInterfaceProvider } from "@opengeni/react/app/lib/simplified-interface";
import { markClassicScrollbars } from "@opengeni/react/scrollbars";
import React from "react";
import { createRoot } from "react-dom/client";
import { App, appDestinationRoutePattern, appRoutePattern } from "./App";
import { apiBaseUrl, bundleDeploymentRevision } from "./api";
import {
  CLIENT_ERRORS_PATH,
  beaconSender,
  createClientErrorReporter,
  installGlobalClientErrorReporting,
  installVitePreloadErrorReporting,
  setClientErrorReporter,
  setDocumentLeaving,
} from "./lib/client-error-reporting";
import {
  createClientSignalReporter,
  setClientSignalReporter,
} from "@opengeni/react/app/lib/client-signals";
import { reportMissingDesktopBridge } from "@opengeni/react/app/lib/desktop";
import { retainIdentityLinkContinuation } from "./lib/identity-link-continuation";
import { setAnalyticsConsentDecisionSender } from "@opengeni/react/app/lib/analytics-consent";
import { recordErrorToasts } from "@opengeni/react/app/lib/recent-errors";
import { installFeedbackTrail } from "@opengeni/react/app/lib/feedback-trail";
import { holdDuringPageWarmup } from "@opengeni/react/app/lib/warm-pages";
import { reportCaughtExceptionToAnalytics } from "./lib/caught-exception-analytics";
import { ANALYTICS_CONSENT_PATH } from "@opengeni/contracts/analytics-consent-report";
import {
  availableSessionStorage,
  currentViteBuildId,
  installLeavingPreloadErrorFilter,
  installVitePreloadRecovery,
  installWarmupPreloadErrorFilter,
} from "./lib/vite-preload-recovery";
import { SimplifiedInterfaceChrome } from "./components/simplified-interface-chrome";
import "./styles.css";
import { toast } from "sonner";

retainIdentityLinkContinuation(window);
// Errors the person was shown go with their next feedback report.
recordErrorToasts(toast);
// So do the latest requests, uncaught errors, failed loads and steps before it.
installFeedbackTrail(window);
// Before the first paint: slim scrollbars where the platform draws classic ones.
markClassicScrollbars(document);
// Error counter and diagnostics (scrubbed, bounded error text); see
// lib/client-error-reporting.ts.
// An undeliverable report is retried once when the browser is next online.
const sendBeacon = beaconSender(`${apiBaseUrl}${CLIENT_ERRORS_PATH}`, globalThis.fetch, {
  retryTarget: window,
});
setClientErrorReporter(
  createClientErrorReporter({ send: sendBeacon, revision: bundleDeploymentRevision || "dev" }),
);
// Failed key requests, live-stream health and web vitals share that beacon;
// see lib/client-signals.ts. Automated browsers (`navigator.webdriver`, such
// as CI acceptance runs) do not report them, so they never skew the series.
const reportClientSignals = !navigator.webdriver;
if (reportClientSignals) {
  setClientSignalReporter(
    createClientSignalReporter({
      send: sendBeacon,
      revision: bundleDeploymentRevision || "dev",
      routePattern: appRoutePattern,
    }),
  );
  // The desktop app's own window without the shell's bridge; see lib/desktop.tsx.
  // The router has not resolved yet, so this names the route it is loading.
  reportMissingDesktopBridge(appDestinationRoutePattern);
}
installGlobalClientErrorReporting({ target: window, routePattern: appRoutePattern });
// Content-free count of analytics banner answers; see lib/analytics-consent.ts.
setAnalyticsConsentDecisionSender(beaconSender(`${apiBaseUrl}${ANALYTICS_CONSENT_PATH}`));
// A load the browser cut off because the page is leaving is not a failure.
// First, so no listener below reports it or reloads over the navigation.
setDocumentLeaving(
  installLeavingPreloadErrorFilter({ target: window, navigation: window.navigation }).leaving,
);
// A failed idle page warm-up is not the person's request: no report, no reload.
installWarmupPreloadErrorFilter({ target: window, hold: holdDuringPageWarmup });
// Before the recovery listener, so the report is sent before a reload starts.
installVitePreloadErrorReporting({ target: window, routePattern: appDestinationRoutePattern });
const preloadRecoveryStorage = availableSessionStorage(window);
if (preloadRecoveryStorage) {
  installVitePreloadRecovery({
    target: window,
    storage: preloadRecoveryStorage,
    buildId: currentViteBuildId(document),
    reload: () => window.location.reload(),
  });
}

// Web vitals load after the page settles, outside the initial bundle graph.
if (reportClientSignals) {
  window.addEventListener(
    "load",
    () =>
      setTimeout(() => {
        void import("./lib/web-vitals-reporting")
          .then(({ installWebVitalsReporting }) => installWebVitalsReporting())
          .catch(() => undefined);
      }, 0),
    { once: true },
  );
}

function renderApp() {
  preloadSavedAppearanceFonts();
  createRoot(document.getElementById("root")!, {
    // Boundaries keep their own fallback; this only adds the consented,
    // scrubbed PostHog report (see lib/analytics.ts) to React's default log.
    onCaughtError: (error, errorInfo) => {
      console.error(error, errorInfo.componentStack);
      reportCaughtExceptionToAnalytics(error, "react_boundary");
    },
  }).render(
    <React.StrictMode>
      <PurchasePresentationProvider showPurchasePrompts={!phoneAppContext}>
        <SimplifiedInterfaceProvider>
          <AppearanceProvider loadFonts={loadAppearanceFonts}>
            <SimplifiedInterfaceChrome>
              <App />
            </SimplifiedInterfaceChrome>
          </AppearanceProvider>
        </SimplifiedInterfaceProvider>
      </PurchasePresentationProvider>
    </React.StrictMode>,
  );
}

// DEV only: answer the vault routes from fixtures (see dev/secrets-mock).
if (import.meta.env.DEV && devSecretsMockRequested()) {
  void import("./dev/secrets-mock")
    .then(({ installSecretsMock }) => installSecretsMock(window))
    .finally(renderApp);
} else {
  renderApp();
}

function devSecretsMockRequested(): boolean {
  try {
    return window.localStorage.getItem("og-dev-secrets-mock") === "1";
  } catch {
    return false;
  }
}
