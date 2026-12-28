import { beginAnalyticsRequest as observeRequest } from "@opengeni/react/app/lib/analytics-observer";
import { noteSuccessfulLogin } from "@opengeni/react/app/lib/analytics-login";
import { observeSessionTurnEvents } from "@opengeni/react/app/lib/analytics-observer";
import { resetSignupAttributionForTests, retainSignupAttribution } from "./signup-attribution";
import { reportCaughtExceptionToAnalytics } from "./caught-exception-analytics";
import { describe, expect, mock, test } from "bun:test";

import {
  applyAnalyticsConsent,
  beginAnalyticsRequest,
  captureAnalyticsEvent,
  syncAnalytics,
  syncAnalyticsIdentity,
} from "./analytics";
import {
  analyticsHasProviders,
  analyticsPreferencesAvailable,
  openAnalyticsPreferences,
  persistAnalyticsConsent,
  storedAnalyticsConsent,
  takePendingAnalyticsPreferencesOpen,
} from "@opengeni/react/app/lib/analytics-consent";

describe("analytics consent", () => {
  test("recognizes only configured provider adapters", () => {
    expect(analyticsHasProviders({ consentRequired: true, providers: {} })).toBe(false);
    expect(
      analyticsHasProviders({
        consentRequired: true,
        providers: { reo: { clientId: "reo_client-1" } },
      }),
    ).toBe(true);
    expect(analyticsPreferencesAvailable({ consentRequired: true, providers: {} })).toBe(false);
    expect(
      analyticsPreferencesAvailable({
        consentRequired: true,
        providers: { reo: { clientId: "reo_client-1" } },
      }),
    ).toBe(true);
    expect(
      analyticsPreferencesAvailable({
        consentRequired: false,
        providers: { reo: { clientId: "reo_client-1" } },
      }),
    ).toBe(false);
  });

  test("persists and validates consent choices", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };

    expect(storedAnalyticsConsent(storage)).toBeNull();
    persistAnalyticsConsent("granted", storage);
    expect(storedAnalyticsConsent(storage)).toBe("granted");
    values.set("opengeni.analyticsConsent", "invalid");
    expect(storedAnalyticsConsent(storage)).toBeNull();
  });

  test("uses the in-memory choice when browser storage is unavailable", () => {
    persistAnalyticsConsent("denied", {
      setItem: () => {
        throw new Error("storage denied");
      },
    });
    expect(
      storedAnalyticsConsent({
        getItem: () => {
          throw new Error("storage denied");
        },
      }),
    ).toBe("denied");
  });

  test("queues preference opens until the lazy manager consumes them", () => {
    expect(takePendingAnalyticsPreferencesOpen()).toBe(false);
    openAnalyticsPreferences();
    expect(takePendingAnalyticsPreferencesOpen()).toBe(true);
    expect(takePendingAnalyticsPreferencesOpen()).toBe(false);
  });
});

describe("analytics providers", () => {
  test("sends only the latest page view while providers initialize", async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const dataLayer: unknown[] = [];
    const fakeWindow = {
      dataLayer,
      localStorage: {
        getItem: () => "granted",
        setItem: () => undefined,
      },
      location: { origin: "https://app.opengeni.ai" },
    };

    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        getElementById: () => null,
        createElement: () => ({ id: "", async: false, src: "" }),
        head: { append: () => undefined },
      },
    });

    try {
      const config = {
        consentRequired: true,
        providers: { ga4: { measurementId: "G-TEST123" } },
      };
      syncAnalytics(config, "/first");
      syncAnalytics(config, "/second");
      noteSuccessfulLogin("ga4-user", "email");
      syncAnalyticsIdentity({
        userId: "ga4-user",
        accountId: "ga4-account",
        accountResolved: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(pageViewLocations(dataLayer)).toEqual(["https://app.opengeni.ai/second"]);
      expect(dataLayer.some((entry) => Array.isArray(entry) && entry[1] === "app_opened")).toBe(
        true,
      );
      expect(
        dataLayer.some((entry) => Array.isArray(entry) && entry[1] === "login_completed"),
      ).toBe(true);
      syncAnalytics(config, "/second");
      syncAnalyticsIdentity({
        userId: "ga4-user",
        accountId: "another-account",
        accountResolved: true,
      });
      syncAnalytics(config, "/second");
      expect(pageViewLocations(dataLayer)).toEqual(["https://app.opengeni.ai/second"]);

      syncAnalytics(config, "/third");
      expect(pageViewLocations(dataLayer)).toEqual([
        "https://app.opengeni.ai/second",
        "https://app.opengeni.ai/third",
      ]);
      persistAnalyticsConsent("denied", fakeWindow.localStorage);
      applyAnalyticsConsent("denied");
    } finally {
      restoreGlobal("window", originalWindow);
      restoreGlobal("document", originalDocument);
    }
  });

  test("initializes Reo with copy capture disabled and unloads it on denial", async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const initCalls: unknown[] = [];
    let unloadCalls = 0;
    const listeners = new Map<string, () => void>();
    const script = {
      id: "",
      async: false,
      src: "",
      addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
      remove: () => undefined,
    };
    const fakeWindow = {
      localStorage: {
        getItem: () => "granted",
        setItem: () => undefined,
      },
      location: { origin: "https://app.opengeni.ai" },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      Reo: undefined as ReoClientForTest | undefined,
    };
    const reo = {
      init: (config: unknown) => initCalls.push(config),
      unload: () => {
        unloadCalls += 1;
      },
    };

    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        getElementById: () => null,
        createElement: () => script,
        head: {
          append: () => {
            fakeWindow.Reo = reo;
            queueMicrotask(() => listeners.get("load")?.());
          },
        },
      },
    });

    try {
      syncAnalytics(
        {
          consentRequired: true,
          providers: { reo: { clientId: "reo_client-1" } },
        },
        "/workspaces",
      );
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(initCalls).toEqual([{ clientID: "reo_client-1", dnt: ["copy", "ai"] }]);
      expect(script.src).toBe("https://static.reo.dev/reo_client-1/reo.js");

      persistAnalyticsConsent("denied", fakeWindow.localStorage);
      applyAnalyticsConsent("denied");
      expect(unloadCalls).toBe(1);
    } finally {
      restoreGlobal("window", originalWindow);
      restoreGlobal("document", originalDocument);
    }
  });

  test("a chat share page loads neither GA4 nor Reo, since its address is the key to the conversation", async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const shareId = "Zq3secretShareKey0000000";
    const scripts: string[] = [];
    const reoInits: unknown[] = [];
    const fakeWindow: Record<string, unknown> & { localStorage: Storage } = {
      localStorage: { getItem: () => "granted", setItem: () => undefined } as unknown as Storage,
      location: { origin: "https://app.opengeni.ai", pathname: `/share/${shareId}` },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };
    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        getElementById: () => null,
        createElement: () => {
          const listeners = new Map<string, () => void>();
          return {
            id: "",
            async: false,
            src: "",
            listeners,
            addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
            remove: () => undefined,
          };
        },
        head: {
          append: (script: { src: string; listeners: Map<string, () => void> }) => {
            scripts.push(script.src);
            if (script.src.includes("reo.dev")) {
              fakeWindow.Reo = {
                init: (config: unknown) => reoInits.push(config),
                unload: () => undefined,
              };
              queueMicrotask(() => script.listeners.get("load")?.());
            }
          },
        },
      },
    });

    try {
      const config = {
        consentRequired: true,
        providers: {
          ga4: { measurementId: "G-TEST123" },
          reo: { clientId: "reo_client-1" },
        },
      };
      syncAnalytics(config, `/share/${shareId}`);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(scripts).toEqual([]);
      expect(reoInits).toEqual([]);
      expect(fakeWindow.gtag).toBeUndefined();

      // Anywhere else in the app the same providers load as before.
      syncAnalytics(config, "/workspaces");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(scripts.some((src) => src.includes("googletagmanager.com"))).toBe(true);
      expect(reoInits).toHaveLength(1);
      expect(JSON.stringify(fakeWindow.dataLayer ?? [])).not.toContain(shareId);

      persistAnalyticsConsent("denied", fakeWindow.localStorage);
      applyAnalyticsConsent("denied");
    } finally {
      restoreGlobal("window", originalWindow);
      restoreGlobal("document", originalDocument);
    }
  });

  /** A consented browser that records the third-party scripts it loads. */
  function trackedBrowser() {
    const scripts: string[] = [];
    const reoInits: unknown[] = [];
    const fakeWindow: Record<string, unknown> & { localStorage: Storage } = {
      localStorage: { getItem: () => "granted", setItem: () => undefined } as unknown as Storage,
      location: { origin: "https://app.opengeni.ai", pathname: "/" },
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };
    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        getElementById: () => null,
        createElement: () => {
          const listeners = new Map<string, () => void>();
          return {
            id: "",
            async: false,
            src: "",
            listeners,
            addEventListener: (type: string, listener: () => void) => listeners.set(type, listener),
            remove: () => undefined,
          };
        },
        head: {
          append: (script: { src: string; listeners: Map<string, () => void> }) => {
            scripts.push(script.src);
            if (script.src.includes("reo.dev")) {
              fakeWindow.Reo = {
                init: (config: unknown) => reoInits.push(config),
                unload: () => undefined,
              };
              queueMicrotask(() => script.listeners.get("load")?.());
            }
          },
        },
      },
    });
    const config = {
      consentRequired: true,
      providers: {
        ga4: { measurementId: "G-TEST123" },
        reo: { clientId: "reo_client-1" },
      },
    };
    const visit = async (path: string) => {
      syncAnalytics(config, path);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const thirdParty = () => ({
      scripts: scripts.filter(
        (src) => src.includes("reo.dev") || src.includes("googletagmanager.com"),
      ),
      reoInits: reoInits.length,
      gtag: fakeWindow.gtag !== undefined,
    });
    const close = () => {
      persistAnalyticsConsent("denied", fakeWindow.localStorage);
      applyAnalyticsConsent("denied");
    };
    return { visit, thirdParty, close };
  }

  test("a tab entered from the iOS app loads neither Reo nor GA4 on any later page, while a browser does", async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    // The marker the app stamps on its entry (`client=ios`), read once at boot
    // and kept for the tab, exactly as purchase prompts read it.
    mock.module("./phone-app-context-boot", () => ({ phoneAppContext: true }));
    try {
      const tab = trackedBrowser();
      // Queryless pages after the marked entry: an app's Site and a document
      // in the app's viewer, then a same-origin page it navigated to.
      await tab.visit("/native-view/workspaces/w-1/sites/s-1");
      await tab.visit("/native-view/workspaces/w-1/artifacts/editable/a-1");
      await tab.visit("/workspaces/w-1");
      expect(tab.thirdParty()).toEqual({ scripts: [], reoInits: 0, gtag: false });
      tab.close();
    } finally {
      mock.module("./phone-app-context-boot", () => ({ phoneAppContext: false }));
      restoreGlobal("window", originalWindow);
      restoreGlobal("document", originalDocument);
    }

    try {
      const browser = trackedBrowser();
      // The phone apps' own pages never load them, even without the marker.
      await browser.visit("/native-sign-in");
      await browser.visit("/native-view/workspaces/w-1/sites/s-1");
      await browser.visit("/native-view/workspaces/w-1/artifacts/editable/a-1");
      expect(browser.thirdParty()).toEqual({ scripts: [], reoInits: 0, gtag: false });
      // An ordinary browser page still loads both, as before.
      await browser.visit("/workspaces/w-1");
      const loaded = browser.thirdParty();
      expect(loaded.reoInits).toBe(1);
      expect(loaded.scripts.some((src) => src.includes("googletagmanager.com"))).toBe(true);
      browser.close();
    } finally {
      restoreGlobal("window", originalWindow);
      restoreGlobal("document", originalDocument);
    }
  });

  test("identifies only by internal IDs and delivers lifecycle events after PostHog loads", async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const calls: Array<[string, ...unknown[]]> = [];
    const posthog = {
      capture: (...args: unknown[]) => calls.push(["capture", ...args]),
      captureException: (...args: unknown[]) => calls.push(["captureException", ...args]),
      group: (...args: unknown[]) => calls.push(["group", ...args]),
      identify: (...args: unknown[]) => calls.push(["identify", ...args]),
      init: (...args: unknown[]) => calls.push(["init", ...args]),
      opt_in_capturing: () => calls.push(["opt_in_capturing"]),
      opt_out_capturing: () => calls.push(["opt_out_capturing"]),
      register_once: (...args: unknown[]) => calls.push(["register_once", ...args]),
      reset: () => calls.push(["reset"]),
      resetGroups: () => calls.push(["resetGroups"]),
    };
    mock.module("posthog-js", () => ({ default: posthog }));
    mock.module("posthog-js/dist/exception-autocapture", () => ({}));
    const fakeWindow = {
      localStorage: {
        getItem: () => "granted",
        setItem: () => undefined,
      },
      location: { origin: "https://app.opengeni.ai" },
    };

    Object.defineProperty(globalThis, "window", { configurable: true, value: fakeWindow });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        getElementById: () => null,
        createElement: () => ({ id: "", async: false, src: "" }),
        head: { append: () => undefined },
      },
    });

    try {
      resetSignupAttributionForTests();
      // A Google sign-up returns with first-touch campaign tokens and a one-shot marker.
      const replaced: string[] = [];
      retainSignupAttribution({
        location: {
          href: "https://app.opengeni.ai/?utm_source=producthunt&ref=producthunt&auth_event=google_signup",
        },
        history: {
          state: null,
          replaceState: (_state: unknown, _title: string, url: string) => replaced.push(url),
        },
      } as unknown as Window);
      expect(replaced).toEqual(["/?utm_source=producthunt&ref=producthunt"]);
      syncAnalytics(
        {
          consentRequired: true,
          providers: {
            posthog: { projectKey: "phc_test", host: "https://eu.i.posthog.com" },
          },
        },
        "/workspaces",
      );
      syncAnalyticsIdentity({ userId: "user-1", accountId: "account-1", accountResolved: true });
      const finishLoadingRequest = observeRequest(
        "/v1/workspaces/11111111-1111-4111-8111-111111111111/sessions",
        "POST",
      );
      finishLoadingRequest(402);
      captureAnalyticsEvent("workspace_created", { workspace_id: "workspace-1" });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(calls.some((call) => call[1] === "session_create_attempted")).toBe(true);
      expect(calls.some((call) => call[1] === "session_create_finished")).toBe(true);
      expect(calls).toContainEqual([
        "register_once",
        { utm_source: "producthunt", ref: "producthunt" },
      ]);
      expect(calls).toContainEqual([
        "capture",
        "signup_completed",
        { method: "google", is_new_user: true, page: "other" },
      ]);
      const initCall = calls.find(([method]) => method === "init");
      expect(initCall?.[2]).toMatchObject({ save_campaign_params: true, save_referrer: true });
      const beforeSend = (
        initCall?.[2] as {
          before_send?: (
            event: {
              uuid: string;
              event: string;
              properties: Record<string, unknown>;
            } | null,
          ) => {
            uuid: string;
            event: string;
            properties: Record<string, unknown>;
          } | null;
        }
      )?.before_send;
      expect(
        beforeSend?.({
          uuid: "event-1",
          event: "session_started",
          properties: { session_id: "session-1" },
        }),
      ).toEqual({
        uuid: "event-1",
        event: "session_started",
        properties: { session_id: "session-1", $geoip_disable: true },
      });
      expect(beforeSend?.(null)).toBeNull();
      const projected = beforeSend?.({
        uuid: "2",
        event: "$identify",
        properties: {
          token: "project-key",
          $current_url: "https://app.opengeni.ai/?secret=sensitive",
          $pathname: "/private-title",
          $title: "private title",
          $referrer: "https://www.producthunt.com/posts/private-path",
          $referring_domain: "www.producthunt.com",
          $session_entry_referring_domain: "private.example",
          utm_source: "producthunt",
          utm_content: "person@sensitive.example",
          // URL-shaped and free-text campaign values fail the closed token rule.
          utm_medium: "https://private.example/path",
          utm_term: "private free text",
          gclid: "sensitive-click",
          ttclid: "sensitive-click",
          _kx: "sensitive-click",
          $search_engine: "private-engine",
          $set_once: {
            $initial_current_url: "https://app.opengeni.ai/?code=sensitive",
            $initial_referrer: "https://private.example/?q=sensitive",
            $initial_referring_domain: "www.producthunt.com",
            $initial_utm_campaign: "launch-day",
            $initial_gclid: "sensitive-click",
            $browser: "Chrome",
          },
        },
      });
      expect(JSON.stringify(projected)).not.toMatch(/sensitive|private/);
      // A chat share page's address never reaches PostHog either.
      const sharePage = beforeSend?.({
        uuid: "3",
        event: "$pageview",
        properties: {
          $current_url: "https://app.opengeni.ai/share/Zq3secretShareKey0000000",
          $pathname: "/share/Zq3secretShareKey0000000",
          page: "other",
        },
      });
      expect(JSON.stringify(sharePage)).not.toContain("Zq3secretShareKey");
      expect(sharePage?.properties.page).toBe("other");
      // The SDK sends person properties beside `properties` for identified
      // users; their initial landing URLs are projected too.
      const withPersonProperties = (
        beforeSend as unknown as (event: Record<string, unknown>) => Record<string, unknown> | null
      )({
        uuid: "3b",
        event: "$exception",
        properties: { $exception_list: [{ type: "TypeError", value: "x" }] },
        $set: { $current_url: "https://app.opengeni.ai/?draft=sensitive", plan: "team" },
        $set_once: {
          $initial_current_url: "https://app.opengeni.ai/?code=sensitive",
          $initial_pathname: "/share/sensitive",
          $initial_referrer: "https://private.example/?q=sensitive",
          $initial_referring_domain: "www.producthunt.com",
        },
      });
      expect(JSON.stringify(withPersonProperties)).not.toMatch(/sensitive|private/);
      expect(withPersonProperties).toMatchObject({
        $set: { plan: "team" },
        $set_once: { $initial_referring_domain: "www.producthunt.com" },
      });
      expect(withPersonProperties?.$set_once).not.toHaveProperty("$geoip_disable");
      // Exceptions are autocaptured and leave the browser without message
      // text, source lines or page addresses.
      expect(initCall?.[2]).toMatchObject({
        capture_exceptions: {
          capture_unhandled_errors: true,
          capture_unhandled_rejections: true,
          capture_console_errors: false,
        },
        error_tracking: { exception_steps: { enabled: false } },
      });
      const exception = beforeSend?.({
        uuid: "4",
        event: "$exception",
        properties: {
          $current_url: "https://app.opengeni.ai/workspaces?draft=sensitive",
          $exception_message: "sensitive draft text",
          $exception_list: [
            {
              type: "TypeError",
              value: "sensitive draft text",
              mechanism: { handled: false, type: "onerror" },
              stacktrace: {
                type: "raw",
                frames: [
                  {
                    platform: "web:javascript",
                    filename: "https://app.opengeni.ai/assets/index-1.js?sensitive=1",
                    function: "render",
                    lineno: 1,
                    colno: 2,
                    context_line: "sensitive source line",
                  },
                ],
              },
            },
          ],
        },
      });
      expect(JSON.stringify(exception)).not.toContain("sensitive");
      expect(exception?.properties).toMatchObject({
        $exception_types: ["TypeError"],
        page: "other",
        $exception_list: [
          {
            type: "TypeError",
            value: "[redacted]",
            stacktrace: {
              frames: [{ filename: "https://app.opengeni.ai/assets/index-1.js", lineno: 1 }],
            },
          },
        ],
      });
      // A failed lazy-module load is counted by the first-party beacon only.
      expect(
        beforeSend?.({
          uuid: "5",
          event: "$exception",
          properties: {
            $exception_list: [
              { type: "TypeError", value: "Failed to fetch dynamically imported module: x" },
            ],
          },
        }),
      ).toBeNull();
      // Errors React boundaries catch are reported through the SDK, bounded.
      const caught = new TypeError("render failed");
      for (let index = 0; index < 12; index += 1)
        reportCaughtExceptionToAnalytics(caught, "react_boundary");
      const caughtReports = calls.filter(([method]) => method === "captureException");
      expect(caughtReports).toHaveLength(10);
      expect(caughtReports[0]).toEqual([
        "captureException",
        caught,
        { exception_source: "react_boundary" },
      ]);
      expect(projected?.properties.token).toBe("project-key");
      // Consented campaign tokens and referring domains survive the projection.
      expect(projected?.properties).toMatchObject({
        utm_source: "producthunt",
        $referring_domain: "www.producthunt.com",
        $set_once: {
          $initial_referring_domain: "www.producthunt.com",
          $initial_utm_campaign: "launch-day",
          $browser: "Chrome",
        },
      });

      expect(calls).toContainEqual(["identify", "user-1"]);
      expect(calls).toContainEqual(["group", "account", "account-1"]);
      expect(calls).toContainEqual([
        "capture",
        "$pageview",
        { $current_url: "https://app.opengeni.ai/workspaces", page: "other" },
      ]);
      expect(calls).toContainEqual([
        "capture",
        "workspace_created",
        { workspace_id: "workspace-1", page: "other" },
      ]);

      // A fresh sign-in waits for the account lookup, so the login event is
      // sent after the account group and carries it.
      noteSuccessfulLogin("user-1", "email");
      syncAnalyticsIdentity({ userId: "user-1", accountId: null, accountResolved: false });
      syncAnalytics(
        {
          consentRequired: true,
          providers: { posthog: { projectKey: "phc_test", host: "https://eu.i.posthog.com" } },
        },
        "/workspaces",
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      const loginIndex = () =>
        calls.findIndex(([method, event]) => method === "capture" && event === "login_completed");
      expect(loginIndex()).toBe(-1);
      const groupsBeforeResolution = calls.length;
      syncAnalyticsIdentity({ userId: "user-1", accountId: "account-1", accountResolved: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        calls.filter(([method, event]) => method === "capture" && event === "login_completed"),
      ).toHaveLength(1);
      const groupIndex = calls.findIndex(
        (call, index) =>
          index >= groupsBeforeResolution &&
          call[0] === "group" &&
          call[1] === "account" &&
          call[2] === "account-1",
      );
      expect(groupIndex).toBeGreaterThanOrEqual(0);
      expect(loginIndex()).toBeGreaterThan(groupIndex);

      const finish = beginAnalyticsRequest(
        "/v1/workspaces/11111111-1111-4111-8111-111111111111/sessions",
        "POST",
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      finish(422);
      finish(201);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const attempted = calls
        .slice()
        .reverse()
        .find(([method, event]) => method === "capture" && event === "session_create_attempted");
      const finished = calls
        .slice()
        .reverse()
        .find(([method, event]) => method === "capture" && event === "session_create_finished");
      expect(finished?.[2]).toMatchObject({
        ...(attempted?.[2] as object),
        outcome: "invalid_request",
        http_status: 422,
      });

      const staleFinish = beginAnalyticsRequest(
        "/v1/workspaces/11111111-1111-4111-8111-111111111111/sessions",
        "POST",
      );
      syncAnalyticsIdentity({ userId: "user-2", accountId: "account-2", accountResolved: true });
      staleFinish(201);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(
        calls.filter(
          ([method, event]) => method === "capture" && event === "session_create_finished",
        ),
      ).toHaveLength(2);

      // Funnel milestones are reported only for accepted requests.
      beginAnalyticsRequest("/v1/billing/checkout", "POST")(402);
      beginAnalyticsRequest("/v1/billing/checkout", "POST")(200);
      beginAnalyticsRequest("/v1/auth/organization-onboarding", "POST")(200);
      beginAnalyticsRequest("/v1/auth/organization-onboarding", "GET")(200);
      const organizationKeys = "/v1/organizations/33333333-3333-4333-8333-333333333333/api-keys";
      beginAnalyticsRequest(organizationKeys, "POST")(429);
      beginAnalyticsRequest(organizationKeys, "POST")(201);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const captured = (event: string) =>
        calls.filter(([method, name]) => method === "capture" && name === event);
      expect(captured("checkout_started")).toHaveLength(1);
      expect(captured("organization_setup_completed")).toHaveLength(1);
      expect(captured("api_key_created")).toEqual([
        [
          "capture",
          "api_key_created",
          expect.objectContaining({
            scope: "organization",
            account_id: "33333333-3333-4333-8333-333333333333",
          }),
        ],
      ]);

      // Only the first completed turn of a session this page started is reported.
      const sessionId = "22222222-2222-4222-8222-222222222222";
      observeSessionTurnEvents(sessionId, [{ type: "turn.completed" }]);
      captureAnalyticsEvent("session_started", {
        session_id: sessionId,
        workspace_id: "11111111-1111-4111-8111-111111111111",
        account_id: "account-2",
      });
      observeSessionTurnEvents(sessionId, [{ type: "turn.started" }]);
      observeSessionTurnEvents(sessionId, [{ type: "turn.started" }, { type: "turn.completed" }]);
      observeSessionTurnEvents(sessionId, [{ type: "turn.completed" }, { type: "turn.completed" }]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(captured("first_turn_completed")).toEqual([
        [
          "capture",
          "first_turn_completed",
          {
            page: "other",
            session_id: sessionId,
            workspace_id: "11111111-1111-4111-8111-111111111111",
            account_id: "account-2",
            $insert_id: `first_turn_completed:${sessionId}`,
          },
        ],
      ]);

      // Opening the app as another user waits for the account lookup too, so
      // app_opened carries the account group; a user with no account yet
      // still reports it once the lookup has finished.
      const opened = () =>
        calls.flatMap((call, index) =>
          call[0] === "capture" && call[1] === "app_opened" ? [index] : [],
        );
      const openedBefore = opened().length;
      syncAnalyticsIdentity({ userId: "user-3", accountId: null, accountResolved: false });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(calls).toContainEqual(["identify", "user-3"]);
      expect(opened()).toHaveLength(openedBefore);
      syncAnalyticsIdentity({ userId: "user-3", accountId: "account-3", accountResolved: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(opened()).toHaveLength(openedBefore + 1);
      expect(opened().at(-1)!).toBeGreaterThan(
        calls.findIndex(
          (call) => call[0] === "group" && call[1] === "account" && call[2] === "account-3",
        ),
      );
      syncAnalyticsIdentity({ userId: "user-4", accountId: null, accountResolved: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(opened()).toHaveLength(openedBefore + 2);

      syncAnalyticsIdentity(null);
      expect(calls).toContainEqual(["reset"]);
      applyAnalyticsConsent("denied");
    } finally {
      resetSignupAttributionForTests();
      restoreGlobal("window", originalWindow);
      restoreGlobal("document", originalDocument);
    }
  });
});

type ReoClientForTest = {
  init: (config: unknown) => void;
  unload: () => void;
};

function pageViewLocations(dataLayer: unknown[]): unknown[] {
  return dataLayer
    .filter(
      (entry): entry is [string, string, { page_location: unknown }] =>
        Array.isArray(entry) && entry[0] === "event" && entry[1] === "page_view",
    )
    .map((entry) => entry[2].page_location);
}

function restoreGlobal(name: "document" | "window", descriptor?: PropertyDescriptor): void {
  if (descriptor) {
    Object.defineProperty(globalThis, name, descriptor);
    return;
  }
  Reflect.deleteProperty(globalThis, name);
}
