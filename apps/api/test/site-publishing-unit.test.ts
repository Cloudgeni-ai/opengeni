import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SITE_LIMITS,
  SITE_GATEWAY_BODY_SHA256_HEADER,
  SITE_GATEWAY_SIGNATURE_HEADER,
  SITE_GATEWAY_TIMESTAMP_HEADER,
  SITE_PUBLISH_NOTICE_CODES,
  UNLIMITED_SITE_FLOOD_BRAKES,
  type SiteHostMapRecord,
  type SitePublication,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { resolveWorkspaceModelSelection } from "@opengeni/core";
import { createSiteContentScanner, siteHtmlUrls } from "../src/site-publishing/content-scanner";
import { createSiteEdgeSync } from "../src/site-publishing/edge-sync";
import {
  sameSha256Hex,
  signSiteGatewayRequest,
  verifySiteGatewayRequest,
} from "../src/site-publishing/gateway-signature";
import { siteAgentInstructions } from "../src/site-publishing/agent-data-tools";
import {
  isSubscriptionBilledModel,
  siteOutsideModelChoice,
} from "../src/site-publishing/agent-model";
import {
  effectiveSiteLimits,
  freeSiteLimits,
  normalizedSiteLimitProfileKind,
  siteViewerLimits,
  standardSiteLimits,
} from "../src/site-publishing/limits";
import { publicationAnswer } from "../src/mcp/site-publication-tools";
import { scanSitePageUsage, siteReadinessWarnings } from "../src/site-publishing/readiness";
import { siteClientAddressKey, siteOutsiderUnfundedRefusal } from "../src/site-publishing/runtime";
import {
  clearSiteOutsideFundingMemo,
  rememberSiteOutsideFunding,
  SITE_OUTSIDE_FUNDING_MEMO_MS,
  siteUnfundedReason,
} from "../src/site-publishing/agent-model";
import { insufficientCreditsHttpError } from "../src/http/api-error";
import { HTTPException } from "hono/http-exception";
import { siteAccessNarrowed } from "../src/site-publishing/service";
import {
  siteSessionEventProjection,
  siteSessionEventSseTransform,
} from "../src/site-publishing/session-events";
import {
  siteAcceptedMessageView,
  siteControlResultView,
  siteDraftView,
  siteHumanInputListView,
  siteHumanInputRequestView,
  siteQueueMutationView,
  siteQueueView,
} from "../src/site-publishing/session-views";
import {
  effectiveSiteAccess,
  signedInSiteViewerKind,
  siteGuestsAllowed,
} from "../src/site-publishing/viewer";
import { hexDigest } from "../src/digests";

const CURRENT = "c".repeat(40);
const PREVIOUS = "p".repeat(40);
const PATH = "/v1/site-runtime/site/config";

function verify(
  headers: Record<string, string>,
  overrides: Partial<Parameters<typeof verifySiteGatewayRequest>[0]> = {},
) {
  return verifySiteGatewayRequest({
    method: "POST",
    pathWithQuery: PATH,
    headers: new Headers(headers),
    secrets: [CURRENT, PREVIOUS],
    ...overrides,
  });
}

function signed(
  secret = CURRENT,
  extra: Partial<Parameters<typeof signSiteGatewayRequest>[0]> = {},
) {
  return signSiteGatewayRequest({
    secret,
    method: "POST",
    pathWithQuery: PATH,
    host: "demo-1a2b.sites.example.test",
    body: '{"a":1}',
    visitor: "visitor-abcdefghijklmnop",
    clientIp: "203.0.113.9",
    ...extra,
  });
}

describe("gateway signature", () => {
  test("accepts the current and the previous secret", () => {
    const current = verify(signed());
    expect(current).toEqual({
      ok: true,
      fields: {
        host: "demo-1a2b.sites.example.test",
        session: "",
        visitor: "visitor-abcdefghijklmnop",
        clientIp: "203.0.113.9",
        human: false,
      },
      bodySha256: hexDigest(new TextEncoder().encode('{"a":1}')),
    });
    expect(verify(signed(PREVIOUS)).ok).toBe(true);
    expect(verify(signed(CURRENT, { human: true }))).toMatchObject({
      ok: true,
      fields: { human: true },
    });
  });

  test("refuses a missing, foreign, stale, or tampered signature", () => {
    expect(verify({})).toEqual({ ok: false, reason: "missing_headers" });
    expect(verify(signed("x".repeat(40)))).toEqual({ ok: false, reason: "bad_signature" });
    // Timestamps are whole seconds, so stay well clear of the 30-second window.
    expect(verify(signed(CURRENT, { nowMs: Date.now() - 45_000 }))).toEqual({
      ok: false,
      reason: "skew",
    });
    expect(verify(signed(CURRENT, { nowMs: Date.now() + 45_000 }))).toEqual({
      ok: false,
      reason: "skew",
    });
    // The body hash, path, method and viewer headers are all covered.
    expect(
      verify({
        ...signed(),
        [SITE_GATEWAY_BODY_SHA256_HEADER]: hexDigest(new TextEncoder().encode('{"a":2}')),
      }),
    ).toMatchObject({ reason: "bad_signature" });
    expect(verify(signed(), { pathWithQuery: `${PATH}?x=1` })).toMatchObject({
      reason: "bad_signature",
    });
    expect(verify(signed(), { method: "PUT" })).toMatchObject({ reason: "bad_signature" });
    expect(
      verify({ ...signed(), "x-opengeni-site-visitor": "another-visitor-abcdefgh" }),
    ).toMatchObject({ reason: "bad_signature" });
    expect(
      verify({ ...signed(), "x-opengeni-site-host": "other.sites.example.test" }),
    ).toMatchObject({ reason: "bad_signature" });
    expect(verify({ ...signed(), [SITE_GATEWAY_TIMESTAMP_HEADER]: "12ab" })).toMatchObject({
      reason: "bad_timestamp",
    });
    const header = signed()[SITE_GATEWAY_SIGNATURE_HEADER]!;
    // About 1 in 1,024 signatures already end in "AA"; always change the tail.
    const tampered = `${header.slice(0, -2)}${header.endsWith("AA") ? "BB" : "AA"}`;
    expect(verify({ ...signed(), [SITE_GATEWAY_SIGNATURE_HEADER]: tampered })).toMatchObject({
      reason: "bad_signature",
    });
    expect(verify(signed(), { secrets: [undefined, undefined] })).toEqual({
      ok: false,
      reason: "not_configured",
    });
  });

  test("requires the signed body hash header, as lowercase hex", () => {
    const headers = signed();
    const hash = headers[SITE_GATEWAY_BODY_SHA256_HEADER]!;
    expect(hash).toBe(hexDigest(new TextEncoder().encode('{"a":1}')));
    const withoutHash = { ...headers };
    delete withoutHash[SITE_GATEWAY_BODY_SHA256_HEADER];
    expect(verify(withoutHash)).toEqual({ ok: false, reason: "missing_headers" });
    for (const value of ["", "ABC", hash.toUpperCase(), hash.slice(1), `${hash}0`])
      expect(verify({ ...headers, [SITE_GATEWAY_BODY_SHA256_HEADER]: value })).toEqual({
        ok: false,
        reason: "bad_body_hash",
      });
    // GET and HEAD sign the hash of the empty body.
    expect(signed(CURRENT, { body: "" })[SITE_GATEWAY_BODY_SHA256_HEADER]).toBe(
      hexDigest(new Uint8Array()),
    );
    // The body read afterwards is compared with the signed hash in constant time.
    expect(sameSha256Hex(hexDigest(new TextEncoder().encode('{"a":1}')), hash)).toBe(true);
    expect(sameSha256Hex(hexDigest(new TextEncoder().encode('{"a":2}')), hash)).toBe(false);
    expect(sameSha256Hex("", hash)).toBe(false);
  });

  test("refuses signed requests that also carry app credentials", () => {
    for (const name of ["authorization", "cookie", "x-api-key", "x-opengeni-external-actor"])
      expect(verify({ ...signed(), [name]: "x" })).toEqual({ ok: false, reason: "credentials" });
  });
});

describe("limits", () => {
  const settings = testSettings();

  test("the standard profile is the default; free is its legacy name", () => {
    expect(standardSiteLimits(settings)).toEqual({ ...DEFAULT_SITE_LIMITS });
    expect(freeSiteLimits(settings)).toEqual({ ...DEFAULT_SITE_LIMITS });
    expect(effectiveSiteLimits(settings, null, null)).toEqual({ ...DEFAULT_SITE_LIMITS });
    expect(effectiveSiteLimits(settings, { kind: "free", overrides: null }, null)).toEqual({
      ...DEFAULT_SITE_LIMITS,
    });
    expect(normalizedSiteLimitProfileKind("free")).toBe("standard");
    expect(normalizedSiteLimitProfileKind("credits")).toBe("credits");
    // One Site limit of $10 a month; no per-person limit until an admin sets one.
    expect(DEFAULT_SITE_LIMITS.agentMicrosPerSitePerMonth).toBe(10_000_000);
    expect(DEFAULT_SITE_LIMITS.agentMicrosPerVisitorPerDay).toBeNull();
    expect(DEFAULT_SITE_LIMITS.agentMicrosPerVisitorPerMonth).toBeNull();
  });

  test("settings change the standard limits; the deprecated free settings still apply", () => {
    const tuned = standardSiteLimits(
      testSettings({
        sitesAgentMicrosPerSitePerMonth: 25_000_000,
        sitesAgentMicrosPerPersonPerDay: 400_000,
        sitesGuestConversationsPerVisitorPerDay: 5,
      }),
    );
    expect(tuned.agentMicrosPerSitePerMonth).toBe(25_000_000);
    expect(tuned.agentMicrosPerVisitorPerDay).toBe(400_000);
    expect(tuned.conversationsPerVisitorPerDay).toBe(5);
    const legacy = standardSiteLimits(
      testSettings({
        sitesAgentMicrosPerSitePerMonth: null,
        sitesFreeAgentMicrosPerSitePerMonth: 7_000_000,
      }),
    );
    expect(legacy.agentMicrosPerSitePerMonth).toBe(7_000_000);
  });

  test("the app profile wins over the workspace default", () => {
    const site = effectiveSiteLimits(
      settings,
      { kind: "custom", overrides: { turnsPerConversation: 3, bogus: 1 } },
      { kind: "credits", overrides: null },
    );
    expect(site.turnsPerConversation).toBe(3);
    expect(site.requestsPerMinutePerVisitor).toBe(DEFAULT_SITE_LIMITS.requestsPerMinutePerVisitor);
    const workspace = effectiveSiteLimits(settings, null, { kind: "credits", overrides: null });
    expect(workspace.agentMicrosPerSitePerMonth).toBe(
      DEFAULT_SITE_LIMITS.agentMicrosPerSitePerMonth! * settings.sitesCreditsLimitMultiplier,
    );
  });

  test("overrides adjust any kind's limits, so editing a spend limit keeps the kind", () => {
    const credits = effectiveSiteLimits(
      settings,
      {
        kind: "credits",
        overrides: { __siteLimitsVersion: 2, agentMicrosPerSitePerMonth: 40_000_000 },
      },
      null,
    );
    expect(credits.agentMicrosPerSitePerMonth).toBe(40_000_000);
    // The multiplied guest guards stay.
    expect(credits.conversationsPerSitePerDay).toBe(
      DEFAULT_SITE_LIMITS.conversationsPerSitePerDay! * settings.sitesCreditsLimitMultiplier,
    );
  });

  test("unlimited keeps the flood brakes and custom values cannot pass them", () => {
    const unlimited = effectiveSiteLimits(settings, { kind: "unlimited", overrides: null }, null);
    expect(unlimited.requestsPerMinutePerVisitor).toBe(
      UNLIMITED_SITE_FLOOD_BRAKES.requestsPerMinutePerVisitor,
    );
    expect(unlimited.agentMicrosPerConversation).toBe(
      UNLIMITED_SITE_FLOOD_BRAKES.agentMicrosPerConversation,
    );
    expect(unlimited.agentMicrosPerSitePerMonth).toBeNull();
    const custom = effectiveSiteLimits(
      settings,
      {
        kind: "custom",
        overrides: { requestsPerMinutePerVisitor: null, agentMicrosPerConversation: 9e12 },
      },
      null,
    );
    expect(custom.requestsPerMinutePerVisitor).toBe(
      UNLIMITED_SITE_FLOOD_BRAKES.requestsPerMinutePerVisitor,
    );
    expect(custom.agentMicrosPerConversation).toBe(
      UNLIMITED_SITE_FLOOD_BRAKES.agentMicrosPerConversation,
    );
  });

  test("the previous release's prefilled free defaults read as the new defaults", () => {
    // The old custom form saved every field prefilled with the old free values.
    const prefilled = effectiveSiteLimits(
      settings,
      {
        kind: "custom",
        overrides: {
          conversationsPerVisitorPerDay: 10,
          conversationsPerSitePerDay: 50,
          turnsPerConversation: 20,
          agentMicrosPerConversation: 20_000,
          agentMicrosPerVisitorPerDay: 200_000,
          agentMicrosPerSitePerMonth: 5_000_000,
        },
      },
      null,
    );
    // No $0.02 conversation cap and no per-person limit; the owner's own value stays.
    expect(prefilled).toEqual({ ...DEFAULT_SITE_LIMITS, agentMicrosPerSitePerMonth: 5_000_000 });
    // A guest's conversation is capped by the standard guard, not $0.02.
    expect(siteViewerLimits(prefilled, "guest").agentMicrosPerConversation).toBe(
      DEFAULT_SITE_LIMITS.agentMicrosPerConversation,
    );
    // A profile saved field by field (the current form, API callers) is read as stored.
    const chosen = effectiveSiteLimits(
      settings,
      { kind: "custom", overrides: { __siteLimitsVersion: 2, agentMicrosPerConversation: 20_000 } },
      null,
    );
    expect(chosen.agentMicrosPerConversation).toBe(20_000);
  });

  test("turning public agents off turns guest agents off everywhere", () => {
    const off = testSettings({ sitesPublicAgentsEnabled: false });
    expect(
      effectiveSiteLimits(off, { kind: "unlimited", overrides: null }, null).guestAgentsEnabled,
    ).toBe(false);
  });
});

describe("limits per viewer", () => {
  const limits = effectiveSiteLimits(
    testSettings(),
    {
      kind: "custom",
      overrides: { agentMicrosPerVisitorPerDay: 500_000, agentsEnabled: false },
    },
    null,
  );

  test("members are never capped by the app and keep its agent when outsiders lose it", () => {
    const member = siteViewerLimits(limits, "member");
    expect(member.agentsEnabled).toBe(true);
    expect(member.guestAgentsEnabled).toBe(true);
    for (const key of [
      "conversationsPerVisitorPerDay",
      "conversationsPerSitePerDay",
      "turnsPerConversation",
      "agentMicrosPerConversation",
      "agentMicrosPerVisitorPerDay",
      "agentMicrosPerVisitorPerMonth",
      "agentMicrosPerSitePerDay",
      "agentMicrosPerSitePerMonth",
    ] as const)
      expect({ key, value: member[key] }).toEqual({ key, value: null });
    // The request flood brake still holds.
    expect(member.requestsPerMinutePerVisitor).toBe(
      DEFAULT_SITE_LIMITS.requestsPerMinutePerVisitor,
    );
  });

  test("invited and signed-in people share the app limit and their per-person limit", () => {
    for (const kind of ["invited", "user"] as const) {
      const viewer = siteViewerLimits(limits, kind);
      expect(viewer.agentsEnabled).toBe(false);
      expect(viewer.agentMicrosPerSitePerMonth).toBe(10_000_000);
      expect(viewer.agentMicrosPerVisitorPerDay).toBe(500_000);
      // No bot guards; the flood brakes are their only conversation caps.
      expect(viewer.conversationsPerVisitorPerDay).toBeNull();
      expect(viewer.turnsPerConversation).toBeNull();
      expect(viewer.conversationsPerSitePerDay).toBe(
        UNLIMITED_SITE_FLOOD_BRAKES.conversationsPerSitePerDay,
      );
      expect(viewer.agentMicrosPerConversation).toBe(
        UNLIMITED_SITE_FLOOD_BRAKES.agentMicrosPerConversation,
      );
    }
  });

  test("anonymous guests also meet the bot guards", () => {
    const guest = siteViewerLimits(limits, "guest");
    expect(guest.conversationsPerVisitorPerDay).toBe(20);
    expect(guest.conversationsPerSitePerDay).toBe(500);
    expect(guest.turnsPerConversation).toBe(50);
    expect(guest.agentMicrosPerConversation).toBe(1_000_000);
    expect(guest.agentMicrosPerVisitorPerDay).toBe(500_000);
  });
});

describe("readiness", () => {
  const page = scanSitePageUsage(`
    const deals = site.data.collection("deals");
    await deals.insert({ name: "Ada" });
    await site.data.collection('notes').patch("1", {});
    const rows = await site.data.collection("prices").query();
    await site.sql.run("top_customers", {});
    await tools.linear.list_issues({});
  `);
  const base = {
    access: "public" as const,
    guestsAllowed: true,
    page,
    requestedTools: 0,
    agent: { enabled: true, tools: ["linear"] },
    collections: [
      { name: "deals", accessMode: "shared" as const, guestAccess: "none" as const },
      { name: "notes", accessMode: "shared" as const, guestAccess: "append" as const },
      { name: "prices", accessMode: "shared_read" as const, guestAccess: "none" as const },
    ],
    queries: [{ name: "top_customers", audience: "signed_in" as const }],
    outsideModel: null,
  };

  test("reads what the page source uses", () => {
    expect(Object.fromEntries(page.collections)).toEqual({
      deals: { writes: true, changes: false },
      notes: { writes: true, changes: true },
      prices: { writes: false, changes: false },
    });
    expect([...page.queries]).toEqual(["top_customers"]);
    expect(page.workspaceTools).toBe(true);
  });

  test("maps writes through every variable assigned to a collection", () => {
    const usage = scanSitePageUsage(`
      let items = site.data.collection("items");
      const $log = site.data.collection("log");
      const other = site.data.collection("other");
      await items.increment("1", "count");
      items = site.data.collection("archive");
      await $log.insert({});
      await my_items.delete("1");
      await x.items.delete("1");
    `);
    expect(Object.fromEntries(usage.collections)).toEqual({
      items: { writes: true, changes: true },
      log: { writes: true, changes: false },
      other: { writes: false, changes: false },
      archive: { writes: true, changes: true },
    });
  });

  test("scans a large page of assignments in linear time", () => {
    // A page made of many collection assignments, or of a long identifier
    // broken by `$`, used to make the scan reread the page per assignment or
    // per identifier position.
    const pages = [
      'x=collection("a")\n'.repeat(116_508),
      Array.from({ length: 40_000 }, (_, i) => `v${i}=collection("c${i}")\n`).join("") +
        Array.from({ length: 40_000 }, (_, i) => `v${i}.put(1)\n`).join(""),
      "a$".repeat(1_048_576),
    ];
    for (const source of pages) {
      const started = performance.now();
      const usage = scanSitePageUsage(source);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(usage.workspaceTools).toBe(false);
    }
    const assignments = scanSitePageUsage(pages[1]!);
    expect(assignments.collections.size).toBe(40_000);
    expect(assignments.collections.get("c39999")).toEqual({ writes: true, changes: true });
  });

  test("names what public visitors can't do, with safe fixes where they exist", () => {
    const warnings = siteReadinessWarnings(base);
    expect(warnings.map((warning) => [warning.code, warning.fix])).toEqual([
      ["workspace_tools_members_only", null],
      ["agent_tools_members_only", null],
      [
        "site_data_guest_write",
        { kind: "site_data_guest_access", collection: "deals", guestAccess: "append" },
      ],
      [
        "site_data_guest_write",
        { kind: "site_data_guest_access", collection: "notes", guestAccess: "own" },
      ],
      [
        "site_data_guest_read",
        { kind: "site_data_guest_access", collection: "prices", guestAccess: "read" },
      ],
      [
        "site_sql_query_signed_in",
        { kind: "site_sql_query_audience", query: "top_customers", audience: "everyone" },
      ],
    ]);
    expect(warnings[0]!.message).toContain("public visitors");
  });

  test("invited apps skip the guest rules and members-only apps have no warnings", () => {
    const invited = siteReadinessWarnings({ ...base, access: "invited", guestsAllowed: false });
    expect(invited.map((warning) => warning.code)).toEqual([
      "workspace_tools_members_only",
      "agent_tools_members_only",
    ]);
    expect(invited[0]!.message).toContain("invited people");
    expect(siteReadinessWarnings({ ...base, access: "members" })).toEqual([]);
  });

  test("a members-only collection or database gets one line instead of guest fixes", () => {
    const membersOnly = siteReadinessWarnings({
      ...base,
      collections: base.collections.map((collection) =>
        collection.name === "prices" ? { ...collection, audience: "members" as const } : collection,
      ),
      databaseAudience: "members",
    });
    const codes = membersOnly.map((warning) => warning.code);
    expect(codes).toContain("site_data_members_only");
    expect(membersOnly.filter((warning) => warning.code === "site_data_members_only").length).toBe(
      2,
    );
    // No fix opens members-only data to guests.
    expect(
      membersOnly.some(
        (warning) =>
          warning.fix?.kind === "site_data_guest_access" && warning.fix.collection === "prices",
      ),
    ).toBe(false);
    expect(
      siteReadinessWarnings({ ...base, access: "members", databaseAudience: "members" }),
    ).toEqual([]);
  });

  test("a public app on a login-only deployment says visitors sign in first", () => {
    const plain = { ...base, page: null, agent: { enabled: false, tools: null } };
    const loginOnly = siteReadinessWarnings({ ...plain, guestsAllowed: false });
    expect(loginOnly).toEqual([
      {
        code: "public_sign_in_required",
        message: "On this deployment, public apps still ask visitors to sign in to Opengeni.",
        suggestion:
          "Anyone with the link can open it after signing in. This is a deployment setting, not a problem with the app or its link.",
        fix: null,
      },
    ]);
    expect(SITE_PUBLISH_NOTICE_CODES.has(loginOnly[0]!.code)).toBe(true);
    // It comes first, ahead of anything the page needs changed.
    expect(siteReadinessWarnings({ ...base, guestsAllowed: false })[0]!.code).toBe(
      "public_sign_in_required",
    );
    expect(siteReadinessWarnings(plain)).toEqual([]);
    expect(
      siteReadinessWarnings({ ...plain, access: "invited", guestsAllowed: false }).map(
        (warning) => warning.code,
      ),
    ).not.toContain("public_sign_in_required");
    // The agent's answer says the sign-in page is expected, not something to fix.
    const view = { warnings: loginOnly } as unknown as SitePublication;
    expect(publicationAnswer(view).nextStep).toStartWith("Nothing to fix.");
    expect(publicationAnswer(view).nextStep).toContain("not a broken link");
    const both = { warnings: siteReadinessWarnings({ ...base, guestsAllowed: false }) };
    expect(publicationAnswer(both as unknown as SitePublication).nextStep).toStartWith(
      "Fix these readiness warnings",
    );
    // The sign-in line stays when there is also something to fix.
    expect(publicationAnswer(both as unknown as SitePublication).nextStep).toContain(
      "\nVisitors sign in before the app opens",
    );
    expect(
      publicationAnswer({
        warnings: siteReadinessWarnings(base),
      } as unknown as SitePublication).nextStep,
    ).not.toContain("not a broken link");
    expect(
      publicationAnswer({ warnings: [] } as unknown as SitePublication).nextStep,
    ).toBeUndefined();
  });

  test("a page too large to read says it was not checked", () => {
    const skipped = siteReadinessWarnings({
      ...base,
      page: null,
      pageTooLarge: true,
      requestedTools: 0,
      agent: { enabled: false, tools: null },
    });
    expect(skipped.map((warning) => warning.code)).toEqual(["page_not_checked"]);
    expect(skipped[0]!.message).toContain("too large to check");
  });

  test("a working credit-billed fallback is no warning; no model for outsiders is", () => {
    const fallback = siteReadinessWarnings({
      ...base,
      page: null,
      agent: { enabled: true, tools: null },
      outsideModel: { kind: "fallback", model: "gpt-6" },
    });
    expect(fallback).toEqual([]);
    const none = siteReadinessWarnings({
      ...base,
      page: null,
      agent: { enabled: true, tools: null },
      outsideModel: { kind: "unavailable" },
    });
    expect(none.map((warning) => warning.code)).toEqual(["agent_model_outside_unavailable"]);
  });

  test("an outside model the workspace can't pay for warns the owner", () => {
    const unfunded = siteReadinessWarnings({
      ...base,
      page: null,
      agent: { enabled: true, tools: null },
      outsideModel: { kind: "same", model: "gpt-6-luna" },
      outsideModelUnfunded: "no_credits",
    });
    expect(unfunded.map((warning) => warning.code)).toEqual(["agent_model_outside_no_credits"]);
    expect(unfunded[0]!.message).toContain("no credits for gpt-6-luna");
    // A used-up allowance is not a credits problem: adding credits won't help.
    const allowance = siteReadinessWarnings({
      ...base,
      page: null,
      agent: { enabled: true, tools: null },
      outsideModel: { kind: "same", model: "gpt-6-luna" },
      outsideModelUnfunded: "allowance_exhausted",
    });
    expect(allowance.map((warning) => warning.code)).toEqual([
      "agent_model_outside_allowance_used",
    ]);
    expect(allowance[0]!.message).toContain("usage allowance is used up");
    expect(allowance[0]!.suggestion).not.toContain("credits");
    // No assistant, or a funded one: nothing to say.
    expect(
      siteReadinessWarnings({
        ...base,
        page: null,
        agent: { enabled: false, tools: null },
        outsideModel: { kind: "same", model: "gpt-6-luna" },
        outsideModelUnfunded: "no_credits",
      }),
    ).toEqual([]);
    expect(
      siteReadinessWarnings({
        ...base,
        page: null,
        agent: { enabled: true, tools: null },
        outsideModel: { kind: "fallback", model: "gpt-6" },
        outsideModelUnfunded: null,
      }),
    ).toEqual([]);
  });
});

describe("a turn the workspace can't pay for, seen from outside the workspace", () => {
  const refusal = (body: unknown, status = 402) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const noCredits = {
    error: {
      status: 402,
      code: "payment_required",
      message:
        "No credits available for this model. Choose a model covered by your promotional credits or add credits.",
      details: { code: "insufficient_credits" },
    },
  };

  test("becomes the assistant's plain refusal for guests and signed-in outsiders", async () => {
    for (const kind of ["guest", "user", "invited"] as const) {
      const translated = await siteOutsiderUnfundedRefusal({ kind }, refusal(noCredits));
      expect(translated?.status).toBe(403);
      expect(translated!.message).toBe("This app's assistant isn't available right now");
      expect(translated!.details).toMatchObject({
        code: "not_available_for_viewer",
        feature: "agent",
        reason: "no_credits",
      });
    }
    const allowance = await siteOutsiderUnfundedRefusal(
      { kind: "guest" },
      refusal({ error: { code: "allowance_exhausted", message: "Allowance used up" } }),
    );
    expect(allowance?.status).toBe(403);
    expect(allowance!.details).toMatchObject({ reason: "allowance_exhausted" });
  });

  test("own-key and API credit refusals never reach an outsider with the owner's prompt", async () => {
    for (const code of ["byok_paid_credit_required", "api_credits_required"]) {
      const translated = await siteOutsiderUnfundedRefusal(
        { kind: "guest" },
        refusal({
          error: {
            status: 402,
            code: "payment_required",
            message: "Add credits to use your own key.",
            details: { code },
          },
        }),
      );
      expect(translated?.status).toBe(403);
      expect(translated!.details).toMatchObject({ reason: "no_credits" });
    }
  });

  test("a translated refusal consumes the body; a passed-through one leaves it readable", async () => {
    const passed = refusal({ error: { code: "payment_required", message: "Other" } });
    expect(await siteOutsiderUnfundedRefusal({ kind: "guest" }, passed)).toBeNull();
    expect(await passed.json()).toEqual({ error: { code: "payment_required", message: "Other" } });
    const translated = refusal(noCredits);
    expect(await siteOutsiderUnfundedRefusal({ kind: "guest" }, translated)).not.toBeNull();
    expect(translated.bodyUsed || translated.body?.locked).toBeTruthy();
  });

  test("only credit and allowance refusals count as the workspace being unable to pay", () => {
    expect(siteUnfundedReason({ allowed: true })).toBeNull();
    expect(siteUnfundedReason({ allowed: false, code: "insufficient_credits", message: "x" })).toBe(
      "no_credits",
    );
    expect(siteUnfundedReason({ allowed: false, code: "allowance_exhausted", message: "x" })).toBe(
      "allowance_exhausted",
    );
    expect(
      siteUnfundedReason({
        allowed: false,
        code: "max_monthly_cost_micros_per_account",
        message: "monthly model cost limit reached",
      }),
    ).toBeNull();
  });

  test("site.config reuses a funding answer briefly, shares one in flight, forgets failures", async () => {
    clearSiteOutsideFundingMemo();
    let calls = 0;
    const check = (answer: "no_credits" | null) => async () => {
      calls += 1;
      return answer;
    };
    const t0 = 1_000_000;
    // Concurrent callers share one check.
    const [a, b] = await Promise.all([
      rememberSiteOutsideFunding("k", t0, check("no_credits")),
      rememberSiteOutsideFunding("k", t0, check(null)),
    ]);
    expect([a, b, calls]).toEqual(["no_credits", "no_credits", 1]);
    // Within the window the answer is reused; other keys are separate.
    expect(await rememberSiteOutsideFunding("k", t0 + 29_999, check(null))).toBe("no_credits");
    expect(await rememberSiteOutsideFunding("other", t0, check(null))).toBeNull();
    expect(calls).toBe(2);
    // Once it lapses, the next caller checks again.
    expect(
      await rememberSiteOutsideFunding("k", t0 + SITE_OUTSIDE_FUNDING_MEMO_MS, check(null)),
    ).toBeNull();
    expect(calls).toBe(3);
    // A failed check is not remembered.
    await expect(
      rememberSiteOutsideFunding("bad", t0, async () => {
        throw new Error("db down");
      }),
    ).rejects.toThrow("db down");
    expect(await rememberSiteOutsideFunding("bad", t0, check("no_credits"))).toBe("no_credits");
    clearSiteOutsideFundingMemo();
  });

  test("core's no-credits refusal carries a stable details.code", () => {
    const decision = { allowed: false, code: "insufficient_credits", message: "No credits" };
    const mapped = insufficientCreditsHttpError(
      new HTTPException(402, { message: "No credits", cause: decision }),
    );
    expect(mapped?.status).toBe(402);
    expect(mapped?.code).toBe("payment_required");
    expect(mapped?.details).toEqual({ code: "insufficient_credits" });
    expect(mapped?.message).toBe("No credits");
    for (const other of [
      new HTTPException(402, { message: "x", cause: { ...decision, code: "allowance_exhausted" } }),
      new HTTPException(429, { message: "x", cause: decision }),
      new HTTPException(402, { message: "x" }),
      new Error("x"),
    ])
      expect(insufficientCreditsHttpError(other)).toBeNull();
  });

  test("members, other refusals and the app's own budgets pass through unchanged", async () => {
    expect(await siteOutsiderUnfundedRefusal({ kind: "member" }, refusal(noCredits))).toBeNull();
    // Only a 402 that says why: an unexplained payment_required is not
    // assumed to be the workspace's credits.
    expect(
      await siteOutsiderUnfundedRefusal(
        { kind: "guest" },
        refusal({ error: { code: "payment_required", message: "Something else" } }),
      ),
    ).toBeNull();
    expect(
      await siteOutsiderUnfundedRefusal(
        { kind: "guest" },
        refusal({
          error: {
            code: "payment_required",
            message: "App usage",
            details: { code: "site_platform_quota_exhausted" },
          },
        }),
      ),
    ).toBeNull();
    expect(
      await siteOutsiderUnfundedRefusal(
        { kind: "guest" },
        refusal({ error: { code: "session_usage_limit_reached", message: "Budget" } }),
      ),
    ).toBeNull();
    expect(
      await siteOutsiderUnfundedRefusal({ kind: "guest" }, refusal(noCredits, 429)),
    ).toBeNull();
    expect(
      await siteOutsiderUnfundedRefusal(
        { kind: "guest" },
        new Response("not json", { status: 402 }),
      ),
    ).toBeNull();
  });
});

describe("App agent instructions", () => {
  test("name the viewer and say plainly what a person outside the workspace can't get", () => {
    const host = { site: { id: "site-1", title: "Shop" } } as never;
    const tools = ["site_data_query", "site_data_write"];
    const guest = siteAgentInstructions(host, { kind: "guest" }, tools, "Be brief.");
    expect(guest).toContain("an anonymous visitor");
    expect(guest).toContain("only use this app's own data");
    expect(guest).toContain("say plainly that you can't do it here");
    expect(guest.endsWith("\n\nBe brief.")).toBe(true);
    const member = siteAgentInstructions(host, { kind: "member" }, tools, null);
    expect(member).toBe("");
    expect(siteAgentInstructions(host, { kind: "member" }, tools, "Be brief.")).toBe("Be brief.");
  });
});

describe("agent model for people outside the workspace", () => {
  test("subscription models are recognised by catalog cost or provider prefix", () => {
    expect(isSubscriptionBilledModel([], "codex/gpt-6-astra")).toBe(true);
    expect(isSubscriptionBilledModel([], "supergrok/grok-5")).toBe(true);
    expect(isSubscriptionBilledModel([], "antigravity/gemini-3-pro")).toBe(true);
    expect(isSubscriptionBilledModel([], "gpt-6")).toBe(false);
  });

  test("credit-billed models stay; a subscription with no credit-billed default is refused", () => {
    const input = {
      settings: testSettings(),
      selections: [],
      workspaceDefaults: null,
      organizationDefaults: null,
    };
    const selections = resolveWorkspaceModelSelection({
      settings: input.settings,
      policy: null,
      codexSubscriptionActive: false,
      xaiSubscriptionActive: false,
    });
    expect(
      siteOutsideModelChoice({ ...input, selections, agentModel: input.settings.openaiModel }),
    ).toEqual({
      kind: "same",
      model: input.settings.openaiModel,
    });
    expect(siteOutsideModelChoice({ ...input, agentModel: "codex/gpt-6-astra" })).toEqual({
      kind: "unavailable",
    });
    expect(
      siteOutsideModelChoice({ ...input, selections, agentModel: "antigravity/gemini-3-pro" }),
    ).toEqual({
      kind: "unavailable",
    });
  });

  test("the workspace default is resolved to a concrete model, never left to the session", () => {
    const settings = testSettings();
    const choice = siteOutsideModelChoice({
      settings,
      selections: resolveWorkspaceModelSelection({
        settings,
        policy: null,
        codexSubscriptionActive: false,
        xaiSubscriptionActive: false,
      }),
      agentModel: null,
      workspaceDefaults: null,
      organizationDefaults: null,
    });
    expect(choice.kind).toBe("same");
    expect(
      choice.kind === "same" && typeof choice.model === "string" && choice.model.length > 0,
    ).toBe(true);
  });
});

describe("viewer access", () => {
  const open = { sitesPublicEnabled: true, sitesLoginOnly: false };
  test("members, invited people and anyone signed in", () => {
    const base = { member: false, email: "ada@example.com", invitedEmails: ["ada@example.com"] };
    expect(signedInSiteViewerKind({ ...base, access: "members" })).toBeNull();
    expect(signedInSiteViewerKind({ ...base, access: "members", member: true })).toBe("member");
    expect(signedInSiteViewerKind({ ...base, access: "invited" })).toBe("invited");
    expect(signedInSiteViewerKind({ ...base, access: "invited", email: null })).toBeNull();
    expect(signedInSiteViewerKind({ ...base, access: "invited", invitedEmails: [] })).toBeNull();
    expect(signedInSiteViewerKind({ ...base, access: "public", invitedEmails: [] })).toBe("user");
  });

  test("guests only on public apps of deployments that allow them", () => {
    expect(siteGuestsAllowed("public", open)).toBe(true);
    expect(siteGuestsAllowed("invited", open)).toBe(false);
    expect(siteGuestsAllowed("public", { ...open, sitesLoginOnly: true })).toBe(false);
    expect(siteGuestsAllowed("public", { ...open, sitesPublicEnabled: false })).toBe(false);
    expect(effectiveSiteAccess("public", { ...open, sitesPublicEnabled: false })).toBe("members");
  });
});

describe("edge sync", () => {
  const record: SiteHostMapRecord = {
    v: 1,
    hostname: "demo-1a2b.sites.example.test",
    siteId: crypto.randomUUID(),
    status: "active",
    access: "public",
    versionId: crypto.randomUUID(),
    title: "Demo",
    noindex: true,
    generation: 5,
    updatedAt: new Date().toISOString(),
  };
  const cloudflare = {
    sitesCloudflareApiToken: "token",
    sitesCloudflareAccountId: "account",
    sitesCloudflareKvNamespaceId: "namespace",
    sitesCloudflareZoneId: "zone",
    sitesHostMapTtlSeconds: 300,
  };

  test("is a no-op without settings", async () => {
    const calls: string[] = [];
    const sync = createSiteEdgeSync(
      { ...cloudflare, sitesCloudflareApiToken: undefined, sitesCloudflareZoneId: undefined },
      { fetch: (async (url: string) => (calls.push(url), new Response(null))) as never },
    );
    expect(await sync.putHostRecord(record)).toBe("disabled");
    expect(await sync.purgeHost(record.hostname)).toBe("disabled");
    expect(calls).toEqual([]);
  });

  test("never replaces a newer generation, retries failures, and purges by host", async () => {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    let stored: SiteHostMapRecord | null = { ...record, generation: 7 };
    let failures = 1;
    const fetchImpl = async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      calls.push({ method, url, ...(typeof init.body === "string" ? { body: init.body } : {}) });
      if (method === "GET") {
        if (failures-- > 0) return new Response("busy", { status: 503 });
        return stored ? Response.json(stored) : new Response(null, { status: 404 });
      }
      if (method === "PUT") stored = JSON.parse(String(init.body));
      return new Response(null, { status: 200 });
    };
    const sync = createSiteEdgeSync(cloudflare, { fetch: fetchImpl as never, backoffMs: 0 });
    expect(await sync.putHostRecord(record)).toBe("skipped_newer");
    stored = null;
    expect(await sync.putHostRecord(record)).toBe("written");
    const put = calls.find((call) => call.method === "PUT")!;
    expect(put.url).toContain("/accounts/account/storage/kv/namespaces/namespace/values/");
    expect(put.url).toContain(encodeURIComponent(`host:${record.hostname}`));
    expect(put.url).toContain("expiration_ttl=300");
    expect(JSON.parse(put.body!)).toEqual(record);
    expect(await sync.purgeHost(record.hostname)).toBe("purged");
    const purge = calls.at(-1)!;
    expect(purge.url).toContain("/zones/zone/purge_cache");
    expect(JSON.parse(purge.body!)).toEqual({ hosts: [record.hostname] });
  });
});

describe("content scanner", () => {
  test("is off without a Web Risk key and never calls out", async () => {
    const calls: string[] = [];
    const scanner = createSiteContentScanner(testSettings(), {
      fetch: (async (url: string) => (calls.push(url), new Response("{}"))) as never,
    });
    expect(scanner.name).toBe("none");
    expect(await scanner.scanHtml('<a href="https://evil.example/">x</a>')).toEqual({
      status: "none",
      findings: [],
    });
    expect(calls).toEqual([]);
  });

  test("Web Risk records flagged URLs found in the HTML", async () => {
    const scanner = createSiteContentScanner(testSettings({ sitesWebRiskApiKey: "key" }), {
      fetch: (async (url: string) =>
        Response.json(
          url.includes(encodeURIComponent("https://evil.example/"))
            ? { threat: { threatTypes: ["SOCIAL_ENGINEERING"] } }
            : {},
        )) as never,
    });
    const html = '<a href="https://evil.example/">x</a><img src="https://fine.example/a.png">';
    expect(siteHtmlUrls(html)).toEqual(["https://evil.example/", "https://fine.example/a.png"]);
    expect(await scanner.scanHtml(html)).toEqual({
      status: "flagged",
      findings: [{ url: "https://evil.example/", threatTypes: ["SOCIAL_ENGINEERING"] }],
    });
  });
});

describe("App agents", () => {
  test("viewers stop when an app is unpublished, its access narrows or its agent turns off", () => {
    const base = {
      status: "active" as const,
      access: "invited" as const,
      invitedEmails: ["a@example.com", "b@example.com"],
      agent: { enabled: true, model: null, instructions: null, tools: null, guestTools: false },
    };
    expect(siteAccessNarrowed(base, base)).toBeNull();
    expect(siteAccessNarrowed(base, { ...base, status: "unpublished" })).toBe("unpublished");
    expect(siteAccessNarrowed(base, { ...base, access: "members" })).toBe("access_narrowed");
    expect(siteAccessNarrowed(base, { ...base, invitedEmails: ["a@example.com"] })).toBe(
      "access_narrowed",
    );
    expect(
      siteAccessNarrowed(base, { ...base, invitedEmails: [...base.invitedEmails, "c@x.io"] }),
    ).toBeNull();
    expect(siteAccessNarrowed(base, { ...base, access: "public" })).toBeNull();
    expect(siteAccessNarrowed(base, { ...base, agent: { ...base.agent, enabled: false } })).toBe(
      "agent_disabled",
    );
  });
});

describe("App-safe session events", () => {
  const SECRET = "sk-live-secret-argument";
  const base = {
    id: "5b0d6f8e-0d37-4b8f-9c43-0f1c6c1f7a01",
    workspaceId: "0e4c3a4d-6c50-4d1b-8f4e-2a5d8f1c9b11",
    sessionId: "9a1f2b3c-4d5e-4f60-8a7b-1c2d3e4f5a6b",
    occurredAt: "2026-10-14T12:00:00.000Z",
    turnId: "1f2e3d4c-5b6a-4978-8695-a4b3c2d1e0f9",
    turnGeneration: 3,
    turnAttemptId: "7c6b5a49-3827-4615-9a04-8f7e6d5c4b3a",
    turnAssociation: "current",
    duplicateOfEventId: null,
    duplicateReason: null,
    payloadCodecVersion: 1,
    payloadReadBounded: false,
    clientEventId: "opengeni:internal-key",
  };
  const envelopeKeys = ["id", "sessionId", "sequence", "occurredAt", "type", "turnId", "payload"];

  test("an answer stored with web-search citation handles and link tracking reaches a viewer without them", () => {
    // The bytes of a handle as a Codex model wrote it, from a stored answer.
    const handle = Buffer.from(
      "ee888063697465ee88827475726e32313132383373656172636830ee8881",
      "hex",
    ).toString("utf8");
    const message = siteSessionEventProjection({
      ...base,
      sequence: 4,
      type: "agent.message.completed",
      payload: {
        text: `It applies from 1 July. ${handle} See https://example.org/rules?utm_source=openai&id=4`,
        messageId: "msg_1",
      },
    });
    expect(message?.payload).toEqual({
      text: "It applies from 1 July. See https://example.org/rules?id=4",
      messageId: "msg_1",
    });
  });

  test("keeps message text and tool names, never tool arguments, outputs or internal ids", () => {
    const longText = "word ".repeat(2000);
    const message = siteSessionEventProjection({
      ...base,
      sequence: 4,
      type: "agent.message.completed",
      payload: { text: longText, messageId: "msg_1", phase: "final_answer", usage: { cost: 9 } },
    });
    expect(message).toEqual({
      id: base.id,
      sessionId: base.sessionId,
      sequence: 4,
      occurredAt: base.occurredAt,
      type: "agent.message.completed",
      turnId: base.turnId,
      payload: { text: longText, messageId: "msg_1", phase: "final_answer" },
    });
    const call = siteSessionEventProjection({
      ...base,
      sequence: 5,
      type: "agent.toolCall.created",
      payload: { id: "call_1", name: "crm_lookup", arguments: { token: SECRET }, raw: SECRET },
    });
    expect(call?.payload).toEqual({ id: "call_1", name: "crm_lookup" });
    const output = siteSessionEventProjection({
      ...base,
      sequence: 6,
      type: "agent.toolCall.output",
      payload: { id: "call_1", output: { isError: true, content: [{ text: SECRET }] } },
    });
    expect(output?.payload).toEqual({ id: "call_1", error: true });
    const failed = siteSessionEventProjection({
      ...base,
      sequence: 7,
      type: "turn.failed",
      payload: { code: "provider_error", error: `upstream said ${SECRET}`, retryable: true },
    });
    expect(failed?.payload).toEqual({ code: "provider_error", retryable: true });
    // The credits a turn charged are the operator's, never a Site viewer's.
    const turnUsage = {
      creditsMicros: 41_230,
      tokens: { input: 18_200, output: 950 },
      breakdown: { model: 39_100, webSearch: 2_130, imageGeneration: 0, other: 0 },
    };
    expect(
      siteSessionEventProjection({
        ...base,
        sequence: 7,
        type: "turn.completed",
        payload: { maintenance: "none", usage: turnUsage },
      })?.payload,
    ).toEqual({ maintenance: "none" });
    expect(
      siteSessionEventProjection({
        ...base,
        sequence: 7,
        type: "turn.failed",
        payload: { code: "provider_error", usage: turnUsage },
      })?.payload,
    ).toEqual({ code: "provider_error" });
    const user = siteSessionEventProjection({
      ...base,
      sequence: 8,
      type: "user.message",
      payload: { text: "Hi", resources: [{ id: SECRET }], initiator: { userId: SECRET } },
    });
    expect(user).toMatchObject({ clientEventId: base.clientEventId, payload: { text: "Hi" } });
    for (const event of [message, call, output, failed, user]) {
      expect(JSON.stringify(event)).not.toContain(SECRET);
      expect(Object.keys(event!).filter((key) => !envelopeKeys.includes(key))).toEqual(
        event === user ? ["clientEventId"] : [],
      );
    }
    expect(
      siteSessionEventProjection(
        { ...base, sequence: 9, type: "user.message", payload: { text: "Hi" } },
        { payload: "none" },
      )?.payload,
    ).toEqual({});
  });

  test("hidden, late and duplicate events become placeholders at the same sequence", () => {
    const placeholder = (sequence: number, coveredThrough?: number) => ({
      id: base.id,
      sessionId: base.sessionId,
      sequence,
      ...(coveredThrough ? { coveredThrough } : {}),
      occurredAt: base.occurredAt,
      type: "session.event.envelope_omitted",
      turnId: null,
      payload: {},
    });
    expect(
      siteSessionEventProjection({
        ...base,
        sequence: 2,
        type: "sandbox.box.created",
        payload: { sandboxId: SECRET },
      }),
    ).toEqual(placeholder(2));
    expect(
      siteSessionEventProjection({
        ...base,
        sequence: 3,
        coveredThrough: 9,
        type: "agent.reasoning.delta",
        payload: { text: SECRET },
      }),
    ).toEqual(placeholder(3, 9));
    expect(
      siteSessionEventProjection({
        ...base,
        sequence: 10,
        type: "agent.message.completed",
        turnAssociation: "late_rejected",
        payload: { text: SECRET },
      }),
    ).toEqual(placeholder(10));
    expect(
      siteSessionEventProjection({
        ...base,
        sequence: 11,
        type: "agent.message.completed",
        duplicateOfEventId: base.id,
        payload: { text: SECRET },
      }),
    ).toEqual(placeholder(11));
    expect(siteSessionEventProjection({ ...base, type: "user.message" })).toBeNull();
    expect(siteSessionEventProjection("not an event")).toBeNull();
  });

  test("the stream transform rewrites split SSE frames and keeps ids and comments", async () => {
    const frame = (sequence: number, covered: number, type: string, payload: unknown) =>
      `id: ${covered}\nevent: ${type}\ndata: ${JSON.stringify({ ...base, sequence, type, payload })}\n\n`;
    const upstream =
      ": connected\n\n" +
      frame(1, 1, "user.message", { text: "Grüße 👋", resources: [SECRET] }) +
      frame(2, 4, "agent.reasoning.delta", { text: SECRET }) +
      frame(5, 5, "agent.toolCall.created", { id: "call_1", name: "crm", arguments: SECRET }) +
      ": heartbeat\n\n";
    const bytes = new TextEncoder().encode(upstream);
    // One byte per chunk: every frame and multi-byte character is split.
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < bytes.length; index += 1)
          controller.enqueue(bytes.slice(index, index + 1));
        controller.close();
      },
    });
    const text = await new Response(source.pipeThrough(siteSessionEventSseTransform())).text();
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(base.workspaceId);
    expect(text).not.toContain(base.turnAttemptId);
    expect(text.startsWith(": connected\n\n")).toBe(true);
    expect(text.endsWith(": heartbeat\n\n")).toBe(true);
    const frames = [...text.matchAll(/^id: (\d+)\nevent: (\S+)\ndata: (.+)$/gmu)].map(
      ([, id, type, data]) => ({ id: Number(id), type, event: JSON.parse(data!) }),
    );
    expect(frames.map(({ id, type }) => [id, type])).toEqual([
      [1, "user.message"],
      [4, "session.event.envelope_omitted"],
      [5, "agent.toolCall.created"],
    ]);
    expect(frames[0]!.event.payload).toEqual({ text: "Grüße 👋" });
    expect(frames[2]!.event.payload).toEqual({ id: "call_1", name: "crm" });
  });
});

describe("App-safe session views", () => {
  const WORKSPACE = "0e4c3a4d-6c50-4d1b-8f4e-2a5d8f1c9b11";
  const SECRET = "vault-item-secret-name";
  const control = {
    state: "paused",
    controlVersion: 3,
    controlEtag: "etag-3",
    directState: "running",
    primaryBlocker: {
      kind: "workspace",
      displayName: "Acme Corp workspace",
      actor: "user:someone",
      reason: "Budget review",
      changedAt: "2026-10-14T10:00:00.000Z",
      revision: 2,
    },
    additionalBlockerCount: 0,
    blockers: [],
    resumeOptions: [
      { scope: "workspace", selectedStateAfter: "running", impactCopy: "Resume Acme Corp" },
      { scope: "session", selectedStateAfter: "running", impactCopy: "Resume this session" },
    ],
    override: { rootSessionId: WORKSPACE, revision: 1 },
    settlement: null,
  };
  const turn = {
    id: "5b0d6f8e-0d37-4b8f-9c43-0f1c6c1f7a01",
    workspaceId: WORKSPACE,
    sessionId: "6c1e7f9f-1e48-4c90-8d54-1f2d7d2f8b12",
    temporalWorkflowId: "turn-workflow-internal",
    status: "queued",
    source: "user",
    position: 2,
    prompt: "Hello",
    tools: [{ kind: "mcp", id: "crm" }],
    metadata: { _opengeniSiteOrigin: { siteId: WORKSPACE } },
    lineage: { parent: WORKSPACE },
    initiator: { kind: "user", subjectId: "user:someone" },
    cancelledBy: "user:someone",
    cancelReason: "internal note",
    sandboxBackend: "docker",
    version: 1,
  };

  test("queues keep the viewer's turns and control state, not the workspace behind them", () => {
    const view = siteQueueView({
      version: 7,
      effectiveControl: control,
      activePersonalConnections: [{ id: "personal" }],
      stoppingPreviousAttempt: false,
      items: [turn],
      pendingInputs: [{ id: "x", summary: "child finished in workspace" }],
      pendingInputAttachment: { turnId: turn.id, inputIds: ["x"] },
    });
    const text = JSON.stringify(view);
    for (const hidden of [WORKSPACE, "turn-workflow-internal", "user:someone", "Acme", "crm"])
      expect(text).not.toContain(hidden);
    expect(view).toMatchObject({
      version: 7,
      pendingInputs: [],
      pendingInputAttachment: null,
      items: [{ id: turn.id, prompt: "Hello", position: 2, tools: [], metadata: {} }],
      effectiveControl: {
        state: "paused",
        controlEtag: "etag-3",
        primaryBlocker: { kind: "workspace", displayName: "Workspace", actor: null, reason: null },
        resumeOptions: [{ scope: "session", impactCopy: "Resume this conversation." }],
        override: null,
      },
    });
    expect(
      siteQueueMutationView({ receipt: { id: "r", actor: "user:x" }, snapshot: {} }),
    ).toMatchObject({ receipt: { id: "r" } });
    expect(
      siteControlResultView({ receipt: { id: "r" }, effectiveControl: control, wakeCount: 1 }),
    ).toMatchObject({ wakeCount: 1, effectiveControl: { primaryBlocker: { actor: null } } });
  });

  test("drafts, accepted messages and human-input requests are text and states only", () => {
    expect(
      siteDraftView({
        revision: 2,
        text: "Draft",
        resources: [{ kind: "artifact", id: WORKSPACE }],
        annotations: [{ id: "a" }],
        model: "m",
      }),
    ).toEqual({ revision: 2, text: "Draft", model: "m", annotations: [], resources: [] });
    const accepted = siteAcceptedMessageView({
      accepted: {
        id: "e1",
        sessionId: turn.sessionId,
        sequence: 4,
        type: "user.message",
        payload: { text: "Hi", resources: [{ id: WORKSPACE }] },
        workspaceId: WORKSPACE,
      },
      turn,
      receipt: { id: "r" },
      routing: "queued_for_execution",
      interruptionCount: 0,
      replay: false,
    });
    expect(JSON.stringify(accepted)).not.toContain(WORKSPACE);
    expect(accepted).toMatchObject({
      accepted: { type: "user.message", payload: { text: "Hi" } },
      turn: { prompt: "Hello" },
      routing: "queued_for_execution",
    });
    const request = {
      id: "7d2f8a00-2f59-4da1-9e65-2a3e8e3f9c23",
      workspaceId: WORKSPACE,
      sessionId: turn.sessionId,
      turnId: turn.id,
      creationAttemptId: "attempt-internal",
      toolCallId: "call-internal",
      status: "answered",
      questions: [
        {
          id: "q",
          kind: "secret",
          prompt: "Key?",
          secret: { item: SECRET },
          skillReview: { skillId: "s" },
        },
      ],
      allowSkip: false,
      response: { answers: [{ questionId: "q", value: SECRET }] },
      respondedBy: "user:someone",
      createdAt: "2026-10-14T10:00:00.000Z",
    };
    const listed = siteHumanInputListView({ requests: [request] });
    const text = JSON.stringify(listed);
    for (const hidden of [WORKSPACE, SECRET, "attempt-internal", "call-internal", "user:someone"])
      expect(text).not.toContain(hidden);
    expect(siteHumanInputRequestView(request)).toMatchObject({
      status: "answered",
      questions: [{ id: "q", kind: "secret", prompt: "Key?" }],
      response: null,
      respondedBy: null,
    });
  });
});

describe("client address rate keys", () => {
  test("IPv6 counts per /64, IPv4 and mapped IPv4 per address", () => {
    expect(siteClientAddressKey("203.0.113.7")).toBe("203.0.113.7");
    expect(siteClientAddressKey(" 2001:DB8:1:2:aaaa:bbbb:cccc:dddd ")).toBe("2001:db8:1:2::/64");
    expect(siteClientAddressKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(siteClientAddressKey("[2001:db8:1:2:ffff::9]")).toBe("2001:db8:1:2::/64");
    expect(siteClientAddressKey("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(siteClientAddressKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(siteClientAddressKey("::ffff:198.51.100.4")).toBe("198.51.100.4");
    expect(siteClientAddressKey("64:ff9b::198.51.100.4")).toBe("64:ff9b:0:0::/64");
    expect(siteClientAddressKey("")).toBe("unknown");
    expect(siteClientAddressKey("not an address")).toBe("not an address");
  });
});
