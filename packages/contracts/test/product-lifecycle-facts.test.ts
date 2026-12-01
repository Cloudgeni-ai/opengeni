import { describe, expect, test } from "bun:test";

import {
  nangoConnectionClass,
  PRODUCT_LIFECYCLE_FACT_ATTRIBUTES,
} from "../src/product-lifecycle-facts";

// The managed analytics ingester (opengeni-ops
// `observability/managed-analytics/lifecycle.ts`) keeps its own copy of these
// lists and skips any fact whose type or attribute it does not know, so a
// value added here and not there silently never reaches analytics. This
// snapshot cannot see that copy; it makes every change deliberate. When you
// change it, update the ops list in the same release, before facts with the
// new value are written.
describe("product lifecycle fact contract", () => {
  test("fact types and attributes change only deliberately", () => {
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

  test("Nango integration keys map to the native connector's class", () => {
    expect(nangoConnectionClass("gmail")).toBe("google");
    expect(nangoConnectionClass("google-calendar")).toBe("google");
    expect(nangoConnectionClass("x")).toBe("x");
    expect(nangoConnectionClass("microsoft-teams")).toBe("microsoft");
    expect(nangoConnectionClass("one-drive")).toBe("microsoft");
    expect(nangoConnectionClass("one-password")).toBe("other");
    expect(nangoConnectionClass("azure-devops")).toBe("azure_devops");
    expect(nangoConnectionClass("xero")).toBe("other");
    expect(nangoConnectionClass("constructor")).toBe("other");
    expect(nangoConnectionClass(null)).toBe("other");
  });
});
