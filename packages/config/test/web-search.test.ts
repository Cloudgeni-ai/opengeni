import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  DEFAULT_BILLING_LEGACY_ACCOUNT_IDS,
  WEB_SEARCH_PROVIDER_CATALOG,
  WEB_SEARCH_PROVIDER_IDS,
  getSettings,
  hostedWebSearchCharge,
  paidHostedToolsChargeCredits,
  resolveWebSearchProvider,
  webSearchCallPricing,
  webSearchCreditMicros,
  webSearchProviderApiKeyEnv,
  webSearchProviderBaseUrlEnv,
  webSearchProviderConfig,
  webSearchToolPlan,
  type WebSearchSettings,
} from "../src";

const base: WebSearchSettings = { webSearchEnabled: true };
const keys = (entries: Record<string, string>): WebSearchSettings["webSearchProviderCredentials"] =>
  Object.fromEntries(Object.entries(entries).map(([id, apiKey]) => [id, { apiKey }]));

/** Every environment variable that configures provider web search. */
const WEB_SEARCH_ENVIRONMENT_VARIABLES = [
  "OPENGENI_WEB_SEARCH_PROVIDER",
  "OPENGENI_WEB_FETCH_PROVIDER",
  "OPENGENI_WEB_SEARCH_PREFER",
  "OPENGENI_WEB_SEARCH_PRICING_JSON",
  "OPENGENI_WEB_SEARCH_REQUEST_TIMEOUT_MS",
  ...WEB_SEARCH_PROVIDER_IDS.flatMap((id) => [
    webSearchProviderApiKeyEnv(id),
    webSearchProviderBaseUrlEnv(id),
  ]),
  // Earlier single-provider names, still honoured.
  "OPENGENI_WEB_SEARCH_API_KEY",
  "OPENGENI_WEB_SEARCH_BASE_URL",
  "OPENGENI_WEB_FETCH_API_KEY",
  "OPENGENI_WEB_FETCH_BASE_URL",
  "OPENGENI_WEB_SEARCH_PROVIDER_MODE",
];

describe("web search provider catalog", () => {
  test("every provider can search or fetch and has a price source", () => {
    for (const id of WEB_SEARCH_PROVIDER_IDS) {
      const entry = WEB_SEARCH_PROVIDER_CATALOG[id];
      expect(entry.id).toBe(id);
      expect(entry.search ?? entry.fetch).not.toBeNull();
      expect(entry.pricingUrl).toMatch(/^https:\/\//u);
    }
  });

  test("the deployment generator passes every variable through", () => {
    const deployment = readFileSync(
      new URL("../../deployment/src/environment-names.ts", import.meta.url),
      "utf8",
    );
    const passthrough = /WEB_SEARCH_PROVIDER_PASSTHROUGH_ENV[^=]*=\s*\[([^\]]*)\]/u.exec(
      deployment,
    )?.[1];
    const listed = [...(passthrough ?? "").matchAll(/"([A-Z0-9_]+)"/gu)].map((match) => match[1]);
    expect(new Set(listed)).toEqual(new Set(WEB_SEARCH_ENVIRONMENT_VARIABLES));
  });
});

describe("web search provider configuration", () => {
  test("is off without a provider key, when set to none, and when web search is off", () => {
    expect(resolveWebSearchProvider(base)).toEqual({ status: "off" });
    expect(resolveWebSearchProvider({ ...base, webSearchProvider: "none" })).toEqual({
      status: "off",
    });
    expect(
      resolveWebSearchProvider({
        webSearchEnabled: false,
        webSearchProviderCredentials: keys({ tinyfish: "key" }),
      }),
    ).toEqual({ status: "off" });
    // A legacy slot key alone never turns the default provider on.
    expect(resolveWebSearchProvider({ ...base, webSearchApiKey: "key" })).toEqual({
      status: "off",
    });
    expect(resolveWebSearchProvider(getSettings({ OPENGENI_ENV: "test" }))).toEqual({
      status: "off",
    });
  });

  test("defaults to TinyFish search and fetch once its key is set", () => {
    const settings = getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_WEB_TINYFISH_API_KEY: "tf-key",
    });
    const tinyfish = { provider: "tinyfish", apiKey: "tf-key", baseUrl: null };
    expect(webSearchProviderConfig(settings)).toEqual({
      preference: "native",
      search: [tinyfish],
      fetch: [tinyfish],
      pricingOverrides: {},
      timeoutMs: 20_000,
    });
  });

  test("reads ordered failover lists and per-provider credentials from the environment", () => {
    const settings = getSettings({
      OPENGENI_ENV: "test",
      OPENGENI_WEB_SEARCH_PROVIDER: "Parallel, tinyfish",
      OPENGENI_WEB_FETCH_PROVIDER: "tinyfish,jina",
      OPENGENI_WEB_PARALLEL_API_KEY: "p-key",
      OPENGENI_WEB_TINYFISH_API_KEY: "tf-key",
      OPENGENI_WEB_JINA_BASE_URL: "http://reader.internal:3000/",
      OPENGENI_WEB_SEARCH_PREFER: "provider",
      OPENGENI_WEB_SEARCH_PRICING_JSON: '{"parallel":{"searchMicros":900,"fetchMicros":900}}',
      OPENGENI_WEB_SEARCH_REQUEST_TIMEOUT_MS: "9000",
    });
    expect(webSearchProviderConfig(settings)).toEqual({
      preference: "provider",
      search: [
        { provider: "parallel", apiKey: "p-key", baseUrl: null },
        { provider: "tinyfish", apiKey: "tf-key", baseUrl: null },
      ],
      fetch: [
        { provider: "tinyfish", apiKey: "tf-key", baseUrl: null },
        { provider: "jina", apiKey: null, baseUrl: "http://reader.internal:3000" },
      ],
      pricingOverrides: { parallel: { searchMicros: 900, fetchMicros: 900 } },
      timeoutMs: 9000,
    });
  });

  test("search providers that can read pages also fetch, in order", () => {
    const config = webSearchProviderConfig({
      ...base,
      webSearchProvider: "perplexity,parallel,searxng",
      webSearchProviderCredentials: {
        ...keys({ perplexity: "a", parallel: "b" }),
        searxng: { baseUrl: "http://searxng.internal" },
      },
    });
    expect(config?.search.map((entry) => entry.provider)).toEqual([
      "perplexity",
      "parallel",
      "searxng",
    ]);
    expect(config?.fetch).toEqual([{ provider: "parallel", apiKey: "b", baseUrl: null }]);
    const none = webSearchProviderConfig({
      ...base,
      webSearchProvider: "parallel",
      webFetchProvider: "none",
      webSearchProviderCredentials: keys({ parallel: "b" }),
    });
    expect(none?.fetch).toEqual([]);
  });

  test("earlier single-provider settings still configure the first provider", () => {
    const config = webSearchProviderConfig({
      ...base,
      webSearchProvider: "searxng",
      webSearchBaseUrl: "http://searxng.example:8080/",
      webFetchProvider: "jina",
      webSearchProviderMode: "replace",
    });
    expect(config).toEqual({
      preference: "provider",
      search: [{ provider: "searxng", apiKey: null, baseUrl: "http://searxng.example:8080" }],
      fetch: [{ provider: "jina", apiKey: null, baseUrl: null }],
      pricingOverrides: {},
      timeoutMs: 20_000,
    });
    const exa = webSearchProviderConfig({
      ...base,
      webSearchProvider: "exa",
      webSearchApiKey: "exa-key",
    });
    expect(exa?.fetch).toEqual([{ provider: "exa", apiKey: "exa-key", baseUrl: null }]);
    expect(
      webSearchProviderConfig({
        ...base,
        webSearchPrefer: "native",
        webSearchProviderMode: "replace",
        webSearchProvider: "exa",
        webSearchApiKey: "k",
      })?.preference,
    ).toBe("native");
  });

  test("a misconfiguration withholds the tools with a reason", () => {
    const cases: Array<[WebSearchSettings, string]> = [
      [{ ...base, webSearchProvider: "google" }, "OPENGENI_WEB_SEARCH_PROVIDER must be none or"],
      [{ ...base, webSearchProvider: " , " }, "OPENGENI_WEB_SEARCH_PROVIDER names no provider"],
      [{ ...base, webSearchProvider: "exa" }, "exa search needs OPENGENI_WEB_EXA_API_KEY"],
      [
        { ...base, webSearchProvider: "exa", webSearchApiKey: "your-key" },
        "exa search needs OPENGENI_WEB_EXA_API_KEY",
      ],
      [
        {
          ...base,
          webSearchProvider: "tinyfish,parallel",
          webSearchProviderCredentials: keys({ tinyfish: "k" }),
        },
        "parallel search needs OPENGENI_WEB_PARALLEL_API_KEY",
      ],
      [{ ...base, webSearchProvider: "searxng" }, "needs OPENGENI_WEB_SEARXNG_BASE_URL"],
      [
        { ...base, webSearchProvider: "searxng", webSearchBaseUrl: "ftp://search" },
        "OPENGENI_WEB_SEARCH_BASE_URL must be an absolute http(s) URL",
      ],
      [
        {
          ...base,
          webSearchProvider: "searxng",
          webSearchProviderCredentials: { searxng: { baseUrl: "http://u:p@search.example" } },
        },
        "OPENGENI_WEB_SEARXNG_BASE_URL must not embed credentials",
      ],
      [
        { ...base, webSearchProvider: "tinyfish", webSearchApiKey: "k", webFetchProvider: "brave" },
        "OPENGENI_WEB_FETCH_PROVIDER must be none or",
      ],
      [
        { ...base, webSearchProvider: "brave", webSearchApiKey: "k", webFetchProvider: "exa" },
        "exa fetch needs OPENGENI_WEB_EXA_API_KEY",
      ],
      [
        { ...base, webSearchProvider: "tinyfish", webSearchApiKey: "k", webSearchPrefer: "x" },
        "OPENGENI_WEB_SEARCH_PREFER must be native or provider",
      ],
      [
        {
          ...base,
          webSearchProvider: "tinyfish",
          webSearchApiKey: "k",
          webSearchProviderMode: "x",
        },
        "OPENGENI_WEB_SEARCH_PROVIDER_MODE must be fallback or replace",
      ],
      [
        { ...base, webSearchProvider: "tinyfish", webSearchApiKey: "k", webSearchPricingJson: "{" },
        "OPENGENI_WEB_SEARCH_PRICING_JSON must be valid JSON",
      ],
      [
        {
          ...base,
          webSearchProvider: "tinyfish",
          webSearchApiKey: "k",
          webSearchPricingJson: '{"searchMicros":-1,"fetchMicros":0}',
        },
        "OPENGENI_WEB_SEARCH_PRICING_JSON is invalid",
      ],
      [
        {
          ...base,
          webSearchProvider: "tinyfish",
          webSearchApiKey: "k",
          webSearchPricingJson: '{"google":{"searchMicros":1,"fetchMicros":1}}',
        },
        "OPENGENI_WEB_SEARCH_PRICING_JSON is invalid",
      ],
    ];
    for (const [settings, reason] of cases) {
      const resolution = resolveWebSearchProvider(settings);
      expect(resolution.status).toBe("invalid");
      expect(resolution.status === "invalid" ? resolution.reason : "").toContain(reason);
      expect(webSearchProviderConfig(settings)).toBeNull();
    }
  });
});

describe("web search tool plan", () => {
  const configured: WebSearchSettings = {
    ...base,
    webSearchProviderCredentials: keys({ tinyfish: "k" }),
  };

  test("unconfigured deployments keep hosted search exactly as resolved", () => {
    expect(webSearchToolPlan(base, { hostedWebSearch: true })).toEqual({
      hostedWebSearch: true,
      providerTools: [],
    });
    expect(webSearchToolPlan(base, { hostedWebSearch: false })).toEqual({
      hostedWebSearch: false,
      providerTools: [],
    });
  });

  test("native preference offers provider tools only where the model has no hosted search", () => {
    expect(webSearchToolPlan(configured, { hostedWebSearch: true })).toEqual({
      hostedWebSearch: true,
      providerTools: [],
    });
    expect(webSearchToolPlan(configured, { hostedWebSearch: false })).toEqual({
      hostedWebSearch: false,
      providerTools: ["web_search", "web_fetch"],
    });
  });

  test("provider preference swaps SDK-hosted search but never SuperGrok's transport search", () => {
    const provider = { ...configured, webSearchPrefer: "provider" };
    expect(webSearchToolPlan(provider, { hostedWebSearch: true })).toEqual({
      hostedWebSearch: false,
      providerTools: ["web_search", "web_fetch"],
    });
    expect(
      webSearchToolPlan(provider, { hostedWebSearch: true, transportHostedSearch: true }),
    ).toEqual({ hostedWebSearch: true, providerTools: [] });
  });

  test("a search-only provider offers web_search alone", () => {
    expect(
      webSearchToolPlan(
        { ...base, webSearchProvider: "brave", webSearchApiKey: "k" },
        { hostedWebSearch: false },
      ).providerTools,
    ).toEqual(["web_search"]);
  });

  test("with credits off, a tool stays while any of its providers is free", () => {
    const billed: WebSearchSettings = {
      ...base,
      billingMode: "stripe",
      webSearchProvider: "parallel,tinyfish",
      webFetchProvider: "parallel",
      webSearchProviderCredentials: keys({ parallel: "p", tinyfish: "t" }),
    };
    expect(
      webSearchToolPlan(billed, { hostedWebSearch: false, creditsDisabled: true }).providerTools,
    ).toEqual(["web_search"]);
    expect(
      webSearchToolPlan(
        { ...billed, webSearchProvider: "parallel" },
        { hostedWebSearch: true, creditsDisabled: true },
      ),
    ).toEqual({ hostedWebSearch: true, providerTools: [] });
  });

  test("paid hosted tools billing credits swaps hosted search for provider tools", () => {
    const billed: WebSearchSettings = {
      ...base,
      billingMode: "stripe",
      webSearchProvider: "tinyfish,parallel",
      webSearchProviderCredentials: keys({ tinyfish: "t", parallel: "p" }),
    };
    expect(
      webSearchToolPlan(billed, { hostedWebSearch: true, hostedToolsBillCredits: true }),
    ).toEqual({ hostedWebSearch: false, providerTools: ["web_search", "web_fetch"] });
    expect(
      webSearchToolPlan(billed, { hostedWebSearch: true, hostedToolsBillCredits: false }),
    ).toEqual({ hostedWebSearch: true, providerTools: [] });
    // Hosted search stays when the turn cannot get a provider web_search.
    expect(
      webSearchToolPlan(
        { ...billed, webSearchProvider: "parallel" },
        { hostedWebSearch: true, hostedToolsBillCredits: true, creditsDisabled: true },
      ),
    ).toEqual({ hostedWebSearch: true, providerTools: [] });
    expect(
      webSearchToolPlan(
        { ...base, billingMode: "stripe" },
        { hostedWebSearch: true, hostedToolsBillCredits: true },
      ),
    ).toEqual({ hostedWebSearch: true, providerTools: [] });
  });

  test("the single check point charges only credit-billed models while billing is active", () => {
    const account = { accountId: "11111111-1111-4111-8111-111111111111" };
    expect(
      paidHostedToolsChargeCredits(
        { billingMode: "stripe" },
        { ...account, chargesOpenGeniCredits: true },
      ),
    ).toBe(true);
    expect(
      paidHostedToolsChargeCredits(
        { billingMode: "disabled", usageLimitsMode: "managed" },
        { ...account, chargesOpenGeniCredits: true },
      ),
    ).toBe(true);
    // Own keys, subscriptions and free-policy models.
    expect(
      paidHostedToolsChargeCredits(
        { billingMode: "stripe" },
        { ...account, chargesOpenGeniCredits: false },
      ),
    ).toBe(false);
    // Billing-off deployments.
    expect(
      paidHostedToolsChargeCredits(
        { billingMode: "disabled", usageLimitsMode: "none" },
        { ...account, chargesOpenGeniCredits: true },
      ),
    ).toBe(false);
  });

  test("legacy billing accounts (CloudGeni's host account) see no new charges", () => {
    const legacy = {
      accountId: "25eacc5d-f383-4f79-910a-b3d11dbf1310",
      chargesOpenGeniCredits: true,
    };
    // The default list exempts CloudGeni's host account.
    expect(paidHostedToolsChargeCredits({ billingMode: "stripe" }, legacy)).toBe(false);
    expect(
      paidHostedToolsChargeCredits(
        { billingMode: "disabled", usageLimitsMode: "managed" },
        { ...legacy, accountId: legacy.accountId.toUpperCase() },
      ),
    ).toBe(false);
    // OPENGENI_BILLING_LEGACY_ACCOUNT_IDS overrides the default list.
    const listed = "22222222-2222-4222-8222-222222222222";
    expect(
      paidHostedToolsChargeCredits(
        { billingMode: "stripe", billingLegacyAccountIds: [listed] },
        { accountId: listed, chargesOpenGeniCredits: true },
      ),
    ).toBe(false);
    expect(
      paidHostedToolsChargeCredits({ billingMode: "stripe", billingLegacyAccountIds: [] }, legacy),
    ).toBe(true);
  });

  test("every internal account on the default legacy list sees no new charges", () => {
    const billed = getSettings({ OPENGENI_ENV: "test", OPENGENI_USAGE_LIMITS_MODE: "managed" });
    expect(DEFAULT_BILLING_LEGACY_ACCOUNT_IDS.length).toBeGreaterThan(1);
    for (const accountId of DEFAULT_BILLING_LEGACY_ACCOUNT_IDS) {
      const turn = { accountId, chargesOpenGeniCredits: true };
      // Loaded settings and a caller that passes no list both use the default.
      expect(paidHostedToolsChargeCredits(billed, turn)).toBe(false);
      expect(paidHostedToolsChargeCredits({ billingMode: "stripe" }, turn)).toBe(false);
    }
    // An ordinary account on the same settings is charged.
    expect(
      paidHostedToolsChargeCredits(billed, {
        accountId: "11111111-1111-4111-8111-111111111111",
        chargesOpenGeniCredits: true,
      }),
    ).toBe(true);
  });

  test("OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING=false turns the new charges off", () => {
    const turn = {
      accountId: "11111111-1111-4111-8111-111111111111",
      chargesOpenGeniCredits: true,
    };
    const billed = { OPENGENI_ENV: "test", OPENGENI_USAGE_LIMITS_MODE: "managed" };
    // On by default.
    expect(getSettings(billed).paidHostedToolsCreditBilling).toBe(true);
    expect(paidHostedToolsChargeCredits(getSettings(billed), turn)).toBe(true);
    const off = getSettings({ ...billed, OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING: "false" });
    expect(off.paidHostedToolsCreditBilling).toBe(false);
    expect(paidHostedToolsChargeCredits(off, turn)).toBe(false);
  });
});

describe("web search pricing", () => {
  test("hosted searches are charged at $10 per 1,000 plus the web-search margin", () => {
    expect(hostedWebSearchCharge({}, 1)).toEqual({
      providerMicros: 10_000,
      creditMicros: 10_500,
      marginBps: 500,
    });
    expect(hostedWebSearchCharge({ creditMarginBpsOverride: 0 }, 3).creditMicros).toBe(30_000);
    expect(hostedWebSearchCharge({}, 0).creditMicros).toBe(0);
    expect(() => hostedWebSearchCharge({}, -1)).toThrow();
  });

  test("list prices come from the catalog and keyless calls are free", () => {
    const config = webSearchProviderConfig({
      ...base,
      webSearchProvider: "parallel,perplexity,exa",
      webFetchProvider: "jina",
      webSearchProviderCredentials: keys({ parallel: "a", perplexity: "b", exa: "c" }),
    })!;
    const [parallel, perplexity, exa] = config.search;
    expect(webSearchCallPricing(config, parallel!, "search")).toEqual({
      providerMicros: 1_000,
      marginBps: 500,
      explicit: false,
    });
    expect(webSearchCallPricing(config, perplexity!, "search").providerMicros).toBe(1_000);
    expect(webSearchCallPricing(config, exa!, "search").providerMicros).toBe(8_000);
    expect(webSearchCallPricing(config, config.fetch[0]!, "fetch").providerMicros).toBe(0);
    const tinyfish = webSearchProviderConfig({
      ...base,
      webSearchProviderCredentials: keys({ tinyfish: "k" }),
    })!;
    expect(webSearchCallPricing(tinyfish, tinyfish.search[0]!, "search").providerMicros).toBe(0);
    expect(webSearchCallPricing(tinyfish, tinyfish.fetch[0]!, "fetch").providerMicros).toBe(0);
  });

  test("an explicit operator price wins, flat or per provider", () => {
    const flat = webSearchProviderConfig({
      ...base,
      webSearchProvider: "firecrawl",
      webSearchApiKey: "k",
      webSearchPricingJson: '{"searchMicros":1660,"fetchMicros":830,"marginBps":1000}',
    })!;
    expect(webSearchCallPricing(flat, flat.fetch[0]!, "fetch")).toEqual({
      providerMicros: 830,
      marginBps: 1000,
      explicit: true,
    });
    const perProvider = webSearchProviderConfig({
      ...base,
      webSearchProvider: "parallel,exa",
      webSearchProviderCredentials: keys({ parallel: "a", exa: "c" }),
      webSearchPricingJson: '{"exa":{"searchMicros":4000,"fetchMicros":1000}}',
    })!;
    expect(webSearchCallPricing(perProvider, perProvider.search[0]!, "search").explicit).toBe(
      false,
    );
    expect(webSearchCallPricing(perProvider, perProvider.search[1]!, "search")).toEqual({
      providerMicros: 4_000,
      marginBps: 500,
      explicit: true,
    });
  });

  test("deployment margin override applies to built-in and explicit provider prices", () => {
    const unset = webSearchProviderConfig(
      getSettings({
        OPENGENI_WEB_SEARCH_PROVIDER: "parallel",
        OPENGENI_WEB_PARALLEL_API_KEY: "key",
      }),
    )!;
    expect(webSearchCallPricing(unset, unset.search[0]!, "search").marginBps).toBe(500);

    const zero = webSearchProviderConfig(
      getSettings({
        OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE: "0",
        OPENGENI_WEB_SEARCH_PROVIDER: "parallel",
        OPENGENI_WEB_PARALLEL_API_KEY: "key",
        OPENGENI_WEB_SEARCH_PRICING_JSON:
          '{"parallel":{"searchMicros":10000,"fetchMicros":4000,"marginBps":2000}}',
      }),
    )!;
    const zeroPricing = webSearchCallPricing(zero, zero.search[0]!, "search");
    expect(zeroPricing).toEqual({ providerMicros: 10_000, marginBps: 0, explicit: true });
    expect(webSearchCreditMicros(zeroPricing.providerMicros, zeroPricing.marginBps)).toBe(10_000);

    const nonDefault = webSearchProviderConfig(
      getSettings({
        OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE: "1250",
        OPENGENI_WEB_SEARCH_PROVIDER: "parallel",
        OPENGENI_WEB_PARALLEL_API_KEY: "key",
      }),
    )!;
    const nonDefaultPricing = webSearchCallPricing(nonDefault, nonDefault.search[0]!, "search");
    expect(nonDefaultPricing.marginBps).toBe(1_250);
    expect(
      webSearchCreditMicros(nonDefaultPricing.providerMicros, nonDefaultPricing.marginBps),
    ).toBe(1_125);
  });

  test("credit cost rounds up after margin", () => {
    expect(webSearchCreditMicros(5_000, 500)).toBe(5_250);
    expect(webSearchCreditMicros(1, 500)).toBe(2);
    expect(webSearchCreditMicros(0, 500)).toBe(0);
    expect(() => webSearchCreditMicros(-1, 500)).toThrow();
  });
});
