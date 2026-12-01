import { describe, expect, test } from "bun:test";

import { PRODUCT_LIFECYCLE_FACT_ATTRIBUTES } from "../src/product-lifecycle-facts";

// The managed analytics database (opengeni-ops
// `observability/managed-analytics/lifecycle.ts`) keeps its own copy of these
// lists and skips any fact whose type or attribute it does not know, so a
// value added here and not there silently never reaches analytics. Changing
// this snapshot is a contract change: update that ops list in the same
// release, before facts with the new value are written.
describe("product lifecycle fact contract", () => {
  test("fact types and attributes stay pinned to the analytics sink's list", () => {
    expect(PRODUCT_LIFECYCLE_FACT_ATTRIBUTES).toEqual({
      "auth.sign_up": ["email", "google", "github", "apple", "microsoft", "other"],
      "auth.email_verified": [],
      "auth.sign_in": ["email", "google", "github", "apple", "microsoft", "other"],
      "organization.setup": ["created", "additional"],
      "model.connected": [
        "codex",
        "supergrok",
        "vercel_gateway",
        "openrouter",
        "anthropic",
        "claude_subscription",
        "opper",
        "elevenlabs",
        "openai",
        "azure_openai",
        "openai_compatible",
      ],
      "credits.purchased": [],
      "credits.granted": ["signup_trial", "coupon", "manual", "other"],
      "connection.created": [
        "slack",
        "github",
        "gitlab",
        "azure_devops",
        "bitbucket",
        "google",
        "microsoft",
        "linear",
        "atlassian",
        "notion",
        "supabase",
        "datadog",
        "posthog",
        "openai",
        "x",
        "other",
      ],
      "connection.revoked": [
        "slack",
        "github",
        "gitlab",
        "azure_devops",
        "bitbucket",
        "google",
        "microsoft",
        "linear",
        "atlassian",
        "notion",
        "supabase",
        "datadog",
        "posthog",
        "openai",
        "x",
        "other",
      ],
      "scheduled_task.created": [],
      "skill.installed": [],
      "slack.user_linked": [],
      "machine.enrolled": [],
      "member.joined": [],
      "user.active": [],
    });
  });

  test("every closed list a connection can produce keeps an `other` fallback", () => {
    // A provider the class function does not know is recorded as `other`;
    // without it the fact would be rejected and the connection not counted.
    expect(PRODUCT_LIFECYCLE_FACT_ATTRIBUTES["connection.created"]).toContain("other");
    expect(PRODUCT_LIFECYCLE_FACT_ATTRIBUTES["connection.revoked"]).toContain("other");
  });
});
