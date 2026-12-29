import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

import {
  assertRootTestDependencyMapComplete,
  createImpactPlan,
  impactPlanConsoleSummary,
  parseGitNameStatus,
} from "./impact";
import { explicitBunTestPath } from "./run-test-shard";
import { sanitizedTestEnvironment } from "./run-unit-shard";
import {
  assertTestTierMapComplete,
  deterministicFileBatches,
  deterministicShards,
  discoverTestFiles,
  fileUsesProcessGlobalTestState,
  integrationShardWeights,
  OPT_IN_TESTS,
  typecheckProjects,
  usesBrowserRunner,
} from "./workspace";

const CURATED_ARTIFACT_BROWSER_E2E = [
  "test/e2e/artifact-spreadsheet-canvas.browser.e2e.ts",
  "test/e2e/artifact-spreadsheet-scroll.browser.e2e.ts",
  "test/e2e/editable-artifacts.browser.e2e.ts",
] as const;
const AI_GATEWAY_CONNECTION_E2E = "test/e2e/ai-gateway-connection.browser.e2e.ts";
const BROWSER_VIEWER_FIT_E2E = "test/e2e/browser-viewer-fit.browser.e2e.ts";
const SECRETS_FAKE_LOGIN_E2E = "test/e2e/secrets-fake-login.browser.e2e.ts";
const EMBEDDED_INTERACTION_VIEWER_E2E = "test/e2e/embedded-interaction-viewer.browser.e2e.ts";
const CLAUDE_SUBSCRIPTION_E2E = "test/e2e/claude-subscription.browser.e2e.ts";
const IOS_PURCHASE_PRESENTATION_E2E = "test/e2e/ios-purchase-presentation.browser.e2e.ts";
const COMPACT_SESSION_VIEW_E2E = "test/e2e/compact-session-view.browser.e2e.ts";
const FAILED_SESSION_RECOVERY_E2E = "test/e2e/failed-session-recovery.browser.e2e.ts";
const FIRST_SEND_REVEAL_E2E = "test/e2e/first-send-reveal.browser.e2e.ts";
const SESSION_LOADING_STARTUP_E2E = "test/e2e/session-loading-startup.browser.e2e.ts";
const COMPOSER_MENUS_E2E = "test/e2e/composer-menus.browser.e2e.ts";
const MODAL_LAYER_E2E = "test/e2e/modal-layer.browser.e2e.ts";
const COMPOSER_KEYBOARD_E2E = "test/e2e/composer-keyboard.browser.e2e.ts";
const COMPOSER_FOCUS_HANDOFF_E2E = "test/e2e/composer-focus-handoff.browser.e2e.ts";
const CONNECTOR_ACCOUNTS_E2E = "test/e2e/connector-accounts.browser.e2e.ts";
const PERSONAL_WORKSPACE_ACCESSIBILITY_E2E =
  "test/e2e/personal-workspace-accessibility.browser.e2e.ts";
const PERSONAL_RESOURCE_ATTACHMENTS_E2E = "test/e2e/personal-resource-attachments.browser.e2e.ts";
const ORGANIZATION_WORKSPACE_ADMINISTRATION_E2E =
  "test/e2e/organization-workspace-administration.browser.e2e.ts";
const ORGANIZATION_RECOVERY_E2E = "test/e2e/organization-recovery.browser.e2e.ts";
const PERSONAL_GITHUB_IDENTITY_E2E = "test/e2e/personal-github-identity.browser.e2e.ts";
const CRYPTO_RANDOM_UUID_E2E = "test/e2e/crypto-random-uuid.browser.e2e.ts";
const WORKSPACE_SWITCHER_TRIGGER_E2E = "test/e2e/workspace-switcher-trigger.browser.e2e.ts";
const SESSION_RAIL_ROW_METADATA_E2E = "test/e2e/session-rail-row-metadata.browser.e2e.ts";
const SESSION_RELAY_HEADERS_E2E = "test/e2e/session-relay-headers.browser.e2e.ts";
const SESSION_SIDEBAR_E2E = "test/e2e/session-sidebar.browser.e2e.ts";
const SESSION_SKILL_REVIEW_E2E = "test/e2e/session-skill-review.browser.e2e.ts";
const SITE_CONVERSATIONS_E2E = "test/e2e/site-conversations.browser.e2e.ts";
const SETUP_ACCOUNT_TOKEN_E2E = "test/e2e/setup-account-token.browser.e2e.ts";
const TIMELINE_SCROLL_BROWSER_E2E = "test/e2e/timeline-scroll.browser.e2e.ts";
const TIMELINE_TIP_FOLLOW_BROWSER_E2E = "test/e2e/timeline-tip-follow.browser.e2e.ts";
const TIMELINE_EXCHANGE_FOLD_BROWSER_E2E = "test/e2e/timeline-exchange-fold.browser.e2e.ts";
const RESTORED_ATTACHMENT_PREVIEW_E2E = "test/e2e/restored-attachment-preview.browser.e2e.ts";
const ARTIFACT_DESKTOP_E2E = "test/e2e/artifact-desktop.browser.e2e.ts";
const ARTIFACT_LIBRARY_E2E = "test/e2e/artifact-library.browser.e2e.ts";
const PREVIEW_LOADING_E2E = "test/e2e/preview-loading.browser.e2e.ts";

describe("fail-closed change impact", () => {
  test("relay header browser coverage follows SDK and header contracts without widening browserd plans", () => {
    for (const path of [
      "packages/sdk/src/client.ts",
      "packages/contracts/src/browser-response-headers.ts",
      SESSION_RELAY_HEADERS_E2E,
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.e2eTests, path).toContain(SESSION_RELAY_HEADERS_E2E);
      expect(plan.unitTests, path).not.toContain(SESSION_RELAY_HEADERS_E2E);
      expect(plan.integrationTests, path).not.toContain(SESSION_RELAY_HEADERS_E2E);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(
      SESSION_RELAY_HEADERS_E2E,
    );
    expect(usesBrowserRunner(SESSION_RELAY_HEADERS_E2E)).toBe(true);
  });
  test("loading/startup is CI-discovered for its web, React, SDK and test-helper dependencies", () => {
    expect(discoverTestFiles().e2e).toContain(SESSION_LOADING_STARTUP_E2E);
    expect(usesBrowserRunner(SESSION_LOADING_STARTUP_E2E)).toBe(true);
    for (const path of [
      SESSION_LOADING_STARTUP_E2E,
      "apps/web/src/context.tsx",
      "packages/react/src/lib/session-startup.tsx",
      "packages/react/src/components/session-status.tsx",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(SESSION_LOADING_STARTUP_E2E);
      expect(plan.unitTests, path).not.toContain(SESSION_LOADING_STARTUP_E2E);
    }
    expect(readFileSync("scripts/run-browser-e2e.ts", "utf8")).toContain(
      `"./${SESSION_LOADING_STARTUP_E2E}"`,
    );
  });
  test("session Skill review follows its web and shared dependencies without widening leaf plans", () => {
    for (const path of [
      SESSION_SKILL_REVIEW_E2E,
      "packages/react/src/app/components/session/session-skill-reviews.tsx",
      "apps/web/test/fixtures/session-skill-review/main.tsx",
      "packages/react/src/components/MessageTimeline.tsx",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(SESSION_SKILL_REVIEW_E2E);
      expect(plan.unitTests, path).not.toContain(SESSION_SKILL_REVIEW_E2E);
      expect(plan.integrationTests, path).not.toContain(SESSION_SKILL_REVIEW_E2E);
    }
    expect(usesBrowserRunner(SESSION_SKILL_REVIEW_E2E)).toBe(true);
    const unrelated = createImpactPlan(["packages/browserd/src/index.ts"]);
    expect(unrelated.mode).toBe("focused");
    expect(unrelated.e2eTests).not.toContain(SESSION_SKILL_REVIEW_E2E);
  });

  test("managed actor response coverage follows web and fixture dependencies", () => {
    const suite = "test/e2e/managed-actor-response.browser.e2e.ts";
    for (const path of [
      suite,
      "apps/web/src/api.ts",
      "apps/web/test/managed-actor-response-fixture.ts",
      "apps/web/test/managed-actor-response.html",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(suite);
      expect(plan.unitTests, path).not.toContain(suite);
      expect(plan.integrationTests, path).not.toContain(suite);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(suite);
  });

  test("Claude connection coverage follows its web and shared dependencies without widening leaf plans", () => {
    for (const path of [
      CLAUDE_SUBSCRIPTION_E2E,
      "apps/web/src/components/models/workspace-models-page.tsx",
      "apps/web/src/components/models/claude-usage.tsx",
      "apps/web/test/claude-subscription-fixture.tsx",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(CLAUDE_SUBSCRIPTION_E2E);
      expect(plan.unitTests, path).not.toContain(CLAUDE_SUBSCRIPTION_E2E);
      expect(plan.integrationTests, path).not.toContain(CLAUDE_SUBSCRIPTION_E2E);
    }
    expect(usesBrowserRunner(CLAUDE_SUBSCRIPTION_E2E)).toBe(true);
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(
      CLAUDE_SUBSCRIPTION_E2E,
    );
  });

  test("native artifact suites belong to the required prepared package lane, never unit shards", () => {
    const tests = discoverTestFiles();
    for (const suite of [
      "apps/api/test/native-report-delivery.test.ts",
      "apps/api/test/native-spreadsheet-transaction-order.test.ts",
    ]) {
      expect(OPT_IN_TESTS[suite]).toContain("required package-contracts gate");
      expect([...tests.unit, ...tests.integration, ...tests.e2e]).not.toContain(suite);
      for (const changed of [
        suite,
        "apps/api/src/editable-artifact-production.ts",
        "apps/api/src/mcp/server.ts",
        "packages/core/src/domain/editable-artifacts/agent-application.ts",
        "packages/db/src/editable-artifacts.ts",
        "packages/db/src/session-goal-reports.ts",
        "packages/db/drizzle/0474_goal_report_requirements.sql",
        "packages/db/drizzle/0785_editable_spreadsheet_ordered_operation_ids.sql",
        "packages/contracts/src/session-goal-reports.ts",
        "packages/testing/src/shared-pg.ts",
        "packages/storage/src/index.ts",
        "packages/artifact-tool/src/runtime-development.ts",
        "scripts/prepare-development-artifact-runtime.ts",
        ".github/workflows/ci.yml",
      ]) {
        const plan = createImpactPlan([changed]);
        expect(plan.unitTests, changed).not.toContain(suite);
        expect(plan.buildPackages, changed).toContain("@opengeni/api-router");
      }
    }
  }, 30_000);

  test("preview loading coverage follows React and testing dependencies without widening leaf plans", () => {
    for (const path of [
      "packages/react/src/components/MessageTimeline.tsx",
      "packages/react/demo/preview-loading-test.html",
      "packages/testing/src/process.ts",
      PREVIEW_LOADING_E2E,
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode).toBe("focused");
      expect(plan.e2eTests).toContain(PREVIEW_LOADING_E2E);
      expect(plan.unitTests).not.toContain(PREVIEW_LOADING_E2E);
    }
    const unrelated = createImpactPlan(["packages/browserd/src/index.ts"]);
    expect(unrelated.mode).toBe("focused");
    expect(unrelated.e2eTests).not.toContain(PREVIEW_LOADING_E2E);
  });

  test("release-owned CLI delivery follows the runtime build dependency closure", () => {
    // ogtool is no longer an independent leaf: runtime builds its managed
    // client asset from the CLI source, including its transitive dependencies.
    for (const path of ["packages/ogtool/src/index.ts", "packages/ogtool/src/cli.ts"]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.affectedPackages, path).toEqual(
        expect.arrayContaining([
          "@opengeni/ogtool",
          "@opengeni/runtime",
          "@opengeni/worker-bundle",
        ]),
      );
      expect(plan.buildPackages, path).toEqual(
        expect.arrayContaining([
          "@opengeni/ogtool",
          "@opengeni/runtime",
          "@opengeni/worker-bundle",
        ]),
      );
      expect(plan.typecheckProjects, path).toEqual(
        expect.arrayContaining(["packages/ogtool", "packages/runtime", "apps/worker"]),
      );
      expect(plan.unitTests, path).toContain(
        "packages/runtime/test/codemode-client-delivery.test.ts",
      );
      expect(plan.integrationTests, path).toContain(
        "test/integration/worker-activity.integration.ts",
      );
    }
  });

  test("the unscoped opengeni CLI package is built, typechecked and tested when it changes", () => {
    const plan = createImpactPlan(["packages/cli/src/index.ts"]);
    expect(plan.mode).toBe("focused");
    expect(plan.affectedPackages).toContain("opengeni");
    expect(plan.buildPackages).toContain("opengeni");
    expect(plan.typecheckProjects).toContain("packages/cli");
    expect(plan.unitTests).toContain("packages/cli/test/cli.test.ts");
  });

  test("documentation-only changes retain every non-runtime public guard", () => {
    const plan = createImpactPlan(["docs/artifact-engine.md", "README.md"]);
    expect(plan.mode).toBe("docs");
    expect(plan.typecheckProjects).toEqual([]);
    expect(plan.unitTests).toEqual([]);
    expect(plan.integrationTests).toEqual([]);
    expect(plan.e2eTests).toEqual([]);
    expect(plan.browserAcceptanceLanes).toEqual([]);
    expect(plan.artifactRuntimeRequired).toBe(false);
    expect(plan.buildPackages).toEqual([]);
    expect(plan.guards).toEqual([
      "format",
      "docs-refs",
      "doc-snippets",
      "generated-fonts",
      "public-hygiene",
      "subscription-contract",
    ]);
  });

  test.each([
    "bun.lock",
    ".bun-version",
    ".changeset/config.json",
    ".github/workflows/ci.yml",
    ".dockerignore",
    "scripts/ci/workspace.ts",
    "scripts/release-publish.sh",
    "packages/db/drizzle/0042_example.sql",
    "packages/agent-proto/src/gen/opengeni_agent.ts",
    "unknown/new-root.ts",
    "test/integration/new-unmapped.integration.ts",
  ])("%s activates the full safety net", (path) => {
    const plan = createImpactPlan([path]);
    expect(plan.mode).toBe("full");
    expect(plan.unitTests.length).toBeGreaterThan(100);
    expect(plan.typecheckProjects).toEqual(typecheckProjects());
    expect(plan.guards).toContain("public-hygiene");
    expect(plan.guards).toContain("migration-ordinals");
    expect(plan.guards).toContain("migration-deployment-mode");
    expect(plan.guards).toContain("migration-online-safety");
    expect(plan.guards).toContain("migration-immutability");
    expect(plan.guards).toContain("migration-previous-release");
    expect(plan.guards).toContain("migration-test-budgets");
    expect(plan.guards).toContain("subscription-contract");
    expect(plan.guards).toContain("path-rules");
    expect(plan.guards).toContain("public-api");
    expect(plan.guards).toContain("development-bootstrap");
    expect(plan.reasons.some((reason) => reason.path === path)).toBe(true);
  });

  test("the fresh-clone development bootstrap guard follows scripts/ and the root manifest", () => {
    for (const path of ["scripts/install-development-tools.ts", "scripts/dev-stack.sh"]) {
      expect(createImpactPlan([path]).guards, path).toContain("development-bootstrap");
    }
    expect(createImpactPlan(["apps/web/src/main.tsx"]).guards).not.toContain(
      "development-bootstrap",
    );
    expect(createImpactPlan(["docs/local-development.md"]).guards).not.toContain(
      "development-bootstrap",
    );
  });

  test("docs and changeset notes alongside code select only the code's tests", () => {
    const code = createImpactPlan(["apps/web/src/main.tsx"]);
    const mixed = createImpactPlan([
      "apps/web/src/main.tsx",
      "docs/artifact-engine.md",
      ".changeset/quiet-web.md",
    ]);
    expect(mixed.mode).toBe("focused");
    expect(mixed.unitTests).toEqual(code.unitTests);
    expect(mixed.typecheckProjects).toEqual(code.typecheckProjects);
    expect(createImpactPlan([".changeset/quiet-web.md"]).mode).toBe("docs");
  });

  test("public API surface guards follow the API, contracts, SDK, and React graph", () => {
    for (const path of [
      "packages/sdk/src/client.ts",
      "packages/contracts/src/index.ts",
      "apps/api/src/app.ts",
      "packages/core/src/domain/sessions.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode).toBe("focused");
      expect(plan.guards).toContain("public-api");
    }
    const web = createImpactPlan(["apps/web/src/main.tsx"]);
    expect(web.guards).not.toContain("public-api");
  });

  test("published SDK compatibility runs in the service tier for every relevant producer and fixture", () => {
    const suite = "test/integration/sdk-compatibility.integration.ts";
    for (const path of [
      "apps/api/src/app.ts",
      "packages/sdk/src/client.ts",
      "packages/contracts/src/index.ts",
      "packages/core/src/domain/sessions.ts",
      "packages/db/src/index.ts",
      "packages/events/src/index.ts",
      "packages/runtime/src/index.ts",
      "apps/worker/src/activities.ts",
      "packages/react/src/index.ts",
      "packages/storage/src/index.ts",
      "packages/testing/src/settings.ts",
      "test/integration/sdk-compatibility/consumer.ts",
      "test/integration/sdk-compatibility/versions.json",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.integrationTests, path).toContain(suite);
      expect(plan.unitTests, path).not.toContain(suite);
    }
    expect(createImpactPlan(["test/integration/sdk-compatibility/versions.json"]).guards).toContain(
      "public-api",
    );
  });

  test("Postgres orchestrator changes run its Temporal handover cases in the service tier", () => {
    const suite = "test/integration/postgres-orchestrator-temporal.integration.ts";
    for (const path of [
      "packages/orchestrator/src/schedules/handover.ts",
      "apps/api/src/orchestrator/workflow-client.ts",
      "packages/orchestrator/src/schedules/tick.ts",
      "apps/worker/src/orchestrator/runtime.ts",
      "packages/orchestrator/src/schedules/fires.ts",
      "packages/orchestrator/src/sql/schedules.ts",
      "packages/config/src/index.ts",
      "test/integration/helpers/orchestrator.ts",
      suite,
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.integrationTests, path).toContain(suite);
      expect(plan.unitTests, path).not.toContain(suite);
    }
  }, 30_000);

  test("the subscription contract guard runs on docs-only and focused plans", () => {
    const contract = createImpactPlan(["docs/subscription-accounts.md"]);
    expect(contract.mode).toBe("docs");
    expect(contract.guards).toContain("subscription-contract");
    for (const path of [
      "packages/testing/src/subscription-reference-model.ts",
      "apps/web/src/main.tsx",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.guards, path).toContain("subscription-contract");
      expect(plan.guards, path).toContain("path-rules");
    }
  });

  test("empty and invalid change sets fail closed", () => {
    for (const changed of [[], ["../outside.ts"], ["/absolute.ts"], ["bad\\path.ts"]]) {
      expect(createImpactPlan(changed).mode).toBe("full");
    }
  }, 30_000);

  test("a package change selects the package, reverse dependents, and linked outputs", () => {
    const sdk = createImpactPlan(["packages/sdk/src/client.ts"]);
    expect(sdk.mode).toBe("focused");
    expect(sdk.affectedPackages).toEqual(
      expect.arrayContaining(["@opengeni/sdk", "@opengeni/react", "opengeni-web"]),
    );
    expect(sdk.typecheckProjects).toContain("packages/sdk");
    expect(sdk.unitTests).toContain("packages/sdk/test/client.test.ts");
    expect(sdk.e2eTests).toEqual([
      "packages/react/test/decision-card-html.browser.e2e.ts",
      "packages/react/test/rolling-activity-reel.browser.e2e.ts",
      "packages/react/test/shimmer-text.browser.e2e.ts",
      "packages/react/test/stopped-reason.browser.e2e.ts",
      "packages/react/test/tailwind-bridge-host.browser.e2e.ts",
      "packages/react/test/timeline-search.browser.e2e.ts",
      "packages/runtime/test/litellm-gateway.e2e.ts",
      "test/e2e/admin-step-up-page-load.browser.e2e.ts",
      "test/e2e/agents.browser.e2e.ts",
      AI_GATEWAY_CONNECTION_E2E,
      "test/e2e/annotation-scroll.browser.e2e.ts",
      "test/e2e/appearance.browser.e2e.ts",
      "test/e2e/approval-press.browser.e2e.ts",
      "test/e2e/approval-room.browser.e2e.ts",
      "test/e2e/archived-chat-status.browser.e2e.ts",
      "test/e2e/artifact-desktop.browser.e2e.ts",
      ARTIFACT_LIBRARY_E2E,
      BROWSER_VIEWER_FIT_E2E,
      "test/e2e/browser.e2e.ts",
      "test/e2e/capabilities.browser.e2e.ts",
      "test/e2e/capability-catalog.browser.e2e.ts",
      "test/e2e/capability-details.browser.e2e.ts",
      "test/e2e/chat-media-entry.browser.e2e.ts",
      CLAUDE_SUBSCRIPTION_E2E,
      "test/e2e/code-editor.browser.e2e.ts",
      "test/e2e/codex-account.browser.e2e.ts",
      COMPACT_SESSION_VIEW_E2E,
      COMPOSER_FOCUS_HANDOFF_E2E,
      COMPOSER_KEYBOARD_E2E,
      COMPOSER_MENUS_E2E,
      "test/e2e/composer-pane.browser.e2e.ts",
      "test/e2e/composer-responsive.browser.e2e.ts",
      "test/e2e/connected-machine-removal.browser.e2e.ts",
      CONNECTOR_ACCOUNTS_E2E,
      "test/e2e/credits-insights.browser.e2e.ts",
      CRYPTO_RANDOM_UUID_E2E,
      "test/e2e/desktop-corner.browser.e2e.ts",
      "test/e2e/desktop-rail.browser.e2e.ts",
      "test/e2e/developer-settings.browser.e2e.ts",
      "test/e2e/embedded-artifact-viewer.browser.e2e.ts",
      EMBEDDED_INTERACTION_VIEWER_E2E,
      "test/e2e/error-branding.browser.e2e.ts",
      "test/e2e/external-vaults.e2e.ts",
      FAILED_SESSION_RECOVERY_E2E,
      FIRST_SEND_REVEAL_E2E,
      "test/e2e/fleet-policy.browser.e2e.ts",
      "test/e2e/form-page-footer.browser.e2e.ts",
      IOS_PURCHASE_PRESENTATION_E2E,
      "test/e2e/lossless-message.browser.e2e.ts",
      "test/e2e/machine-card.browser.e2e.ts",
      "test/e2e/managed-actor-response.browser.e2e.ts",
      "test/e2e/meeting-sticky-bars.browser.e2e.ts",
      "test/e2e/member-connection-access.browser.e2e.ts",
      MODAL_LAYER_E2E,
      "test/e2e/new-conversation.browser.e2e.ts",
      "test/e2e/onepassword-catalog.browser.e2e.ts",
      ORGANIZATION_RECOVERY_E2E,
      ORGANIZATION_WORKSPACE_ADMINISTRATION_E2E,
      PERSONAL_GITHUB_IDENTITY_E2E,
      PERSONAL_RESOURCE_ATTACHMENTS_E2E,
      PERSONAL_WORKSPACE_ACCESSIBILITY_E2E,
      "test/e2e/plugin-discovery.browser.e2e.ts",
      "test/e2e/plugin-removal.browser.e2e.ts",
      PREVIEW_LOADING_E2E,
      "test/e2e/project-profile.browser.e2e.ts",
      "test/e2e/project-rename.browser.e2e.ts",
      "test/e2e/react-compiled-css.browser.e2e.ts",
      "test/e2e/react-demo-mobile.browser.e2e.ts",
      RESTORED_ATTACHMENT_PREVIEW_E2E,
      "test/e2e/secrets-fake-login-suite.browser.e2e.ts",
      "test/e2e/secrets-fake-login.browser.e2e.ts",
      "test/e2e/session-artifact-navigation.browser.e2e.ts",
      "test/e2e/session-capability-cards.browser.e2e.ts",
      "test/e2e/session-conversation-controller.browser.e2e.ts",
      "test/e2e/session-header.browser.e2e.ts",
      "test/e2e/session-lazy-panels.browser.e2e.ts",
      SESSION_LOADING_STARTUP_E2E,
      SESSION_RAIL_ROW_METADATA_E2E,
      SESSION_RELAY_HEADERS_E2E,
      SESSION_SIDEBAR_E2E,
      SESSION_SKILL_REVIEW_E2E,
      "test/e2e/session-usage-limit.browser.e2e.ts",
      SETUP_ACCOUNT_TOKEN_E2E,
      "test/e2e/sidebar-context-menu.browser.e2e.ts",
      "test/e2e/signed-out-page.browser.e2e.ts",
      SITE_CONVERSATIONS_E2E,
      "test/e2e/site-navigation.browser.e2e.ts",
      "test/e2e/site-ui-visual-quality.browser.e2e.ts",
      "test/e2e/skill-review.browser.e2e.ts",
      "test/e2e/slack-access-link.browser.e2e.ts",
      "test/e2e/slack-installation-binding.browser.e2e.ts",
      "test/e2e/slack-settings.browser.e2e.ts",
      "test/e2e/teams-approval.browser.e2e.ts",
      "test/e2e/text-surfaces.browser.e2e.ts",
      "test/e2e/transcription.browser.e2e.ts",
      "test/e2e/usage-allowances.browser.e2e.ts",
      "test/e2e/voice-recording-storage.browser.e2e.ts",
      "test/e2e/workspace-pause-timers.browser.e2e.ts",
      WORKSPACE_SWITCHER_TRIGGER_E2E,
    ]);
    expect(sdk.browserAcceptanceLanes).toEqual([
      "accounts",
      "interaction",
      "knowledge",
      "onboarding",
      "workbench",
    ]);
    expect(sdk.artifactRuntimeRequired).toBe(false);
    expect(sdk.buildPackages).toEqual(expect.arrayContaining(["@opengeni/sdk", "@opengeni/react"]));

    const react = createImpactPlan(["packages/react/src/index.ts"]);
    expect(react.buildPackages).toEqual(
      expect.arrayContaining(["@opengeni/sdk", "@opengeni/react"]),
    );
  });

  test("artifact kernel, native, and runtime sources select package and expensive runtime gates", () => {
    const plan = createImpactPlan([
      "packages/artifact-tool/kernel/src/lib.rs",
      "packages/artifact-tool/src/native.ts",
      "packages/artifact-tool/src/runtime.ts",
    ]);
    expect(plan.mode).toBe("focused");
    expect(plan.affectedPackages).toEqual(
      expect.arrayContaining(["@opengeni/artifact-tool", "@opengeni/react", "opengeni-web"]),
    );
    expect(plan.typecheckProjects).toContain("packages/artifact-tool");
    expect(plan.unitTests).toEqual(
      expect.arrayContaining([
        "packages/artifact-tool/test/document.test.ts",
        "packages/artifact-tool/test/native.test.ts",
        "packages/artifact-tool/test/runtime.test.ts",
      ]),
    );
    expect(plan.integrationTests).toContain("test/integration/api.integration.ts");
    for (const path of CURATED_ARTIFACT_BROWSER_E2E) expect(plan.e2eTests).not.toContain(path);
    expect(plan.buildPackages).toEqual(
      expect.arrayContaining(["@opengeni/artifact-tool", "@opengeni/react", "@opengeni/sdk"]),
    );
    // Focused artifact changes retain impacted browser/E2E coverage; the full
    // cross-platform runtime and multiarch image matrix remains a full-mode gate.
    expect(plan.browserAcceptanceLanes).toContain("workbench");
    expect(plan.artifactRuntimeRequired).toBe(true);
  });

  test("artifact runtime scripts and canonical skills stay focused without skipping consumers", () => {
    const runtime = createImpactPlan(["scripts/build-artifact-runtime-target.ts"]);
    expect(runtime.mode).toBe("focused");
    expect(runtime.affectedPackages).toEqual(
      expect.arrayContaining([
        "@opengeni/api-router",
        "@opengeni/artifact-kernel-wasm-document",
        "@opengeni/artifact-kernel-wasm-presentation",
        "@opengeni/artifact-kernel-wasm-spreadsheet",
        "@opengeni/artifact-tool",
        "@opengeni/react",
        "@opengeni/runtime",
        "@opengeni/sdk",
        "@opengeni/worker-bundle",
      ]),
    );
    expect(runtime.unitTests).toEqual(
      expect.arrayContaining([
        "scripts/artifact-runtime-workflow-contract.test.ts",
        "scripts/build-artifact-kernel-wasm-packages.test.ts",
        "scripts/build-artifact-runtime-target.test.ts",
        "scripts/prepare-development-artifact-runtime.test.ts",
      ]),
    );
    expect(runtime.integrationTests).toContain("test/integration/worker-activity.integration.ts");
    for (const path of CURATED_ARTIFACT_BROWSER_E2E) expect(runtime.e2eTests).not.toContain(path);
    expect(runtime.browserAcceptanceLanes).toContain("workbench");
    expect(runtime.artifactRuntimeRequired).toBe(true);
    expect(runtime.buildPackages).toEqual(
      expect.arrayContaining([
        "@opengeni/artifact-kernel-wasm-document",
        "@opengeni/artifact-kernel-wasm-presentation",
        "@opengeni/artifact-kernel-wasm-spreadsheet",
        "@opengeni/artifact-tool",
        "@opengeni/runtime",
      ]),
    );
    expect(runtime.reasons).toContainEqual({
      path: "scripts/build-artifact-runtime-target.ts",
      reason: "artifact runtime build/verification boundary",
    });

    const skill = createImpactPlan([
      "packages/runtime/src/bundled_artifact_skills/documents/SKILL.md",
    ]);
    expect(skill.mode).toBe("focused");
    expect(skill.affectedPackages).toContain("@opengeni/runtime");
    expect(skill.unitTests).toContain("scripts/bundled-artifact-skills.test.ts");
    expect(skill.reasons).toContainEqual({
      path: "packages/runtime/src/bundled_artifact_skills/documents/SKILL.md",
      reason: "bundled artifact skill source boundary",
    });

    const siteSkill = createImpactPlan(["packages/runtime/src/bundled_site_skills/sites/SKILL.md"]);
    expect(siteSkill.mode).toBe("focused");
    expect(siteSkill.affectedPackages).toContain("@opengeni/runtime");
    expect(siteSkill.unitTests).toContain("scripts/bundled-artifact-skills.test.ts");
  });

  test("React artifact UI selects its browser and full-stack acceptance coverage", () => {
    const plan = createImpactPlan([
      "packages/react/src/components/artifacts/editable-artifact-workbench.tsx",
    ]);
    expect(plan.mode).toBe("focused");
    expect(plan.affectedPackages).toEqual(
      expect.arrayContaining(["@opengeni/react", "opengeni-web"]),
    );
    expect(plan.unitTests).toEqual(
      expect.arrayContaining([
        "packages/react/test/artifact-surface.test.tsx",
        "packages/react/test/editable-artifact-workbench.test.tsx",
      ]),
    );
    for (const path of CURATED_ARTIFACT_BROWSER_E2E) expect(plan.e2eTests).not.toContain(path);
    expect(plan.browserAcceptanceLanes).toEqual([
      "accounts",
      "interaction",
      "knowledge",
      "onboarding",
      "workbench",
    ]);
    expect(plan.artifactRuntimeRequired).toBe(false);
    expect(plan.buildPackages).toEqual(
      expect.arrayContaining(["@opengeni/react", "@opengeni/sdk"]),
    );
  });

  test("session artifact navigation selects impacted E2E coverage", () => {
    const regression = "test/e2e/session-artifact-navigation.browser.e2e.ts";
    for (const path of [
      "packages/react/src/app/components/session/artifact-session-page.tsx",
      "packages/react/src/components/sandbox-workspace.tsx",
      regression,
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.e2eTests).toContain(regression);
    }
  });

  test("artifact library sources and harness select the ordinary browser E2E lane", () => {
    for (const path of [
      "packages/react/src/app/components/artifacts/artifact-library.tsx",
      "apps/web/test/artifact-library-browser.ts",
      "apps/web/test/artifact-library.vite.config.ts",
      "packages/contracts/src/artifact-catalog.ts",
      "packages/sdk/src/artifact-catalog.ts",
      "packages/react/src/artifacts.ts",
      "packages/react/src/timeline/retained-image.ts",
      ARTIFACT_LIBRARY_E2E,
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode).toBe("focused");
      expect(plan.e2eTests).toContain(ARTIFACT_LIBRARY_E2E);
      expect(plan.unitTests).not.toContain(ARTIFACT_LIBRARY_E2E);
      expect(plan.integrationTests).not.toContain(ARTIFACT_LIBRARY_E2E);
    }
    expect(usesBrowserRunner(ARTIFACT_LIBRARY_E2E)).toBe(true);
    expect(OPT_IN_TESTS[ARTIFACT_LIBRARY_E2E]).toBeUndefined();
    for (const path of ["packages/browserd/src/index.ts"]) {
      expect(createImpactPlan([path]).e2eTests).not.toContain(ARTIFACT_LIBRARY_E2E);
    }
  });

  test("chat media browser coverage follows its production and fixture dependencies", () => {
    const browserTest = "test/e2e/chat-media-entry.browser.e2e.ts";
    for (const path of [
      "apps/web/src/components/artifacts/deferred-chat-media.tsx",
      "apps/web/test/chat-media.vite.config.ts",
      "packages/react/src/components/message-timeline.tsx",
      "packages/sdk/src/client.ts",
      browserTest,
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode).toBe("focused");
      expect(plan.e2eTests).toContain(browserTest);
      expect(plan.unitTests).not.toContain(browserTest);
      expect(plan.integrationTests).not.toContain(browserTest);
    }
    expect(usesBrowserRunner(browserTest)).toBe(true);
    for (const path of ["packages/browserd/src/index.ts"]) {
      expect(createImpactPlan([path]).e2eTests).not.toContain(browserTest);
    }
  });

  test("timeline pagination changes select protected interaction browser coverage", () => {
    for (const path of [
      "packages/react/src/components/message-timeline.tsx",
      "packages/react/demo/timeline-collapsed-history-test-harness.tsx",
      TIMELINE_SCROLL_BROWSER_E2E,
      TIMELINE_TIP_FOLLOW_BROWSER_E2E,
      TIMELINE_EXCHANGE_FOLD_BROWSER_E2E,
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode).toBe("focused");
      expect(plan.browserAcceptanceLanes).toContain("interaction");
      expect(plan.e2eTests).not.toContain(TIMELINE_SCROLL_BROWSER_E2E);
      expect(plan.e2eTests).not.toContain(TIMELINE_TIP_FOLLOW_BROWSER_E2E);
      expect(plan.e2eTests).not.toContain(TIMELINE_EXCHANGE_FOLD_BROWSER_E2E);
    }
  });

  test("every browser-account owner selects the real account acceptance lane", () => {
    for (const path of [
      "apps/api/src/routes/managed-auth-session-sets.ts",
      "apps/web/src/components/browser-account-menu.tsx",
      "packages/contracts/src/managed-auth-session-sets.ts",
      "packages/core/src/managed-auth-session-sets.ts",
      "packages/db/src/managed-auth-session-sets.ts",
      "packages/react/src/accounts.tsx",
      "packages/sdk/src/accounts.ts",
      "test/e2e/browser-accounts-acceptance.e2e.ts",
      "test/e2e/browser-account-request-observation.browser.e2e.ts",
      "test/e2e/browser-account-request-observation.ts",
    ]) {
      expect(createImpactPlan([path]).browserAcceptanceLanes).toContain("accounts");
    }
  });

  test("desktop artifact coverage follows its real fixture without widening leaf plans", () => {
    expect(discoverTestFiles().e2e).toContain(ARTIFACT_DESKTOP_E2E);
    expect(usesBrowserRunner(ARTIFACT_DESKTOP_E2E)).toBe(true);
    expect(readFileSync("scripts/run-browser-e2e.ts", "utf8")).toContain(
      `"./${ARTIFACT_DESKTOP_E2E}"`,
    );
    for (const path of [
      ARTIFACT_DESKTOP_E2E,
      "apps/web/test/artifact-desktop.html",
      "apps/web/test/artifact-desktop-fixture.tsx",
      "apps/web/src/styles.css",
      "packages/react/src/components/artifacts/artifact-sandbox.tsx",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(ARTIFACT_DESKTOP_E2E);
      expect(plan.unitTests, path).not.toContain(ARTIFACT_DESKTOP_E2E);
      expect(plan.integrationTests, path).not.toContain(ARTIFACT_DESKTOP_E2E);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(
      ARTIFACT_DESKTOP_E2E,
    );
  });

  test("artifact browser dependency rules do not widen unrelated leaf package plans", () => {
    const plan = createImpactPlan(["packages/browserd/src/index.ts"]);
    expect(plan.mode).toBe("focused");
    for (const path of CURATED_ARTIFACT_BROWSER_E2E) expect(plan.e2eTests).not.toContain(path);
    expect(plan.e2eTests).toEqual([EMBEDDED_INTERACTION_VIEWER_E2E, SECRETS_FAKE_LOGIN_E2E]);
    expect(plan.browserAcceptanceLanes).toEqual([]);
    expect(plan.artifactRuntimeRequired).toBe(false);
  });

  test("modal layering coverage follows the React layer, styles, and fixture", () => {
    expect(usesBrowserRunner(MODAL_LAYER_E2E)).toBe(true);
    for (const path of [
      MODAL_LAYER_E2E,
      "packages/react/src/lib/modal-layer.tsx",
      "packages/react/styles/index.css",
      "packages/react/test/fixtures/modal-layer/main.tsx",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(MODAL_LAYER_E2E);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(
      MODAL_LAYER_E2E,
    );
  });

  test("browser viewer fitting follows the React demo and its dependencies", () => {
    expect(usesBrowserRunner(BROWSER_VIEWER_FIT_E2E)).toBe(true);
    expect(readFileSync("scripts/run-browser-e2e.ts", "utf8")).toContain(
      `"./${BROWSER_VIEWER_FIT_E2E}"`,
    );
    for (const path of [
      BROWSER_VIEWER_FIT_E2E,
      "packages/react/demo/browser-harness.tsx",
      "packages/react/src/components/browser-viewer.tsx",
      "packages/sdk/src/interaction.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(BROWSER_VIEWER_FIT_E2E);
      expect(plan.unitTests, path).not.toContain(BROWSER_VIEWER_FIT_E2E);
      expect(plan.integrationTests, path).not.toContain(BROWSER_VIEWER_FIT_E2E);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(
      BROWSER_VIEWER_FIT_E2E,
    );
  });

  test("error presentation coverage follows its fixture and shared client dependencies", () => {
    const fixture = "test/e2e/error-branding.browser.e2e.ts";
    for (const path of [
      fixture,
      "packages/react/demo/error-branding-test-harness.tsx",
      "packages/react/src/lib/error-message.ts",
      "packages/sdk/src/errors.ts",
    ]) {
      expect(createImpactPlan([path]).e2eTests, path).toContain(fixture);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(fixture);
  });

  test("compact session view follows its web fixture dependencies without widening leaf plans", () => {
    for (const path of [
      COMPACT_SESSION_VIEW_E2E,
      "packages/react/src/app/components/rail/session-list.tsx",
      "packages/sdk/src/client.ts",
      "packages/testing/src/index.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode).toBe("focused");
      expect(plan.e2eTests).toContain(COMPACT_SESSION_VIEW_E2E);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(
      COMPACT_SESSION_VIEW_E2E,
    );
  });

  test("session sidebar coverage follows web fixtures and shared dependencies without widening browserd plans", () => {
    for (const path of [
      "packages/react/src/app/components/rail/session-list.tsx",
      "packages/react/src/app/lib/session-group-window.tsx",
      "apps/web/test/session-sidebar-context.ts",
      "apps/web/test/session-sidebar-fixture.tsx",
      "apps/web/test/session-sidebar-preview.html",
      "apps/web/test/session-sidebar-preview.vite.config.ts",
      "apps/web/test/session-sidebar-tsconfig.json",
      "packages/react/src/hooks/use-workspace-sessions.ts",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
      SESSION_SIDEBAR_E2E,
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(SESSION_SIDEBAR_E2E);
      expect(plan.unitTests, path).not.toContain(SESSION_SIDEBAR_E2E);
      expect(plan.integrationTests, path).not.toContain(SESSION_SIDEBAR_E2E);
    }
    expect(usesBrowserRunner(SESSION_SIDEBAR_E2E)).toBe(true);
    expect(discoverTestFiles().e2e).toContain(SESSION_SIDEBAR_E2E);
    expect(OPT_IN_TESTS[SESSION_SIDEBAR_E2E]).toBeUndefined();
    expect(createImpactPlan(["bun.lock"]).e2eTests).toContain(SESSION_SIDEBAR_E2E);

    const browserd = createImpactPlan(["packages/browserd/src/index.ts"]);
    expect(browserd.mode).toBe("focused");
    expect(browserd.e2eTests).not.toContain(SESSION_SIDEBAR_E2E);
  });

  test("failed-session recovery follows its real route and shared dependencies without widening leaf plans", () => {
    for (const path of [
      FAILED_SESSION_RECOVERY_E2E,
      "packages/react/src/app/routes/session.tsx",
      "packages/react/src/app/components/session/failed-session-actions.tsx",
      "packages/react/src/components/message-timeline.tsx",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(FAILED_SESSION_RECOVERY_E2E);
      expect(plan.unitTests, path).not.toContain(FAILED_SESSION_RECOVERY_E2E);
      expect(plan.integrationTests, path).not.toContain(FAILED_SESSION_RECOVERY_E2E);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(
      FAILED_SESSION_RECOVERY_E2E,
    );
  });

  test("composer menus follow the real web fixture and shared dependencies without widening leaf plans", () => {
    for (const path of [
      COMPOSER_MENUS_E2E,
      "apps/web/test/composer-menus.html",
      "apps/web/test/composer-menus-fixture.tsx",
      "packages/react/src/app/components/composer-mobile-plus.tsx",
      "apps/web/src/components/ui/composer-menu.tsx",
      "packages/react/src/app/components/repository-picker.tsx",
      "packages/react/src/app/components/follow-up-repository-menu-body.tsx",
      "apps/web/src/components/session/new-session-variable-set-picker.tsx",
      "packages/react/src/app/components/pickers.tsx",
      "packages/react/src/index.ts",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(COMPOSER_MENUS_E2E);
      expect(plan.unitTests, path).not.toContain(COMPOSER_MENUS_E2E);
      expect(plan.integrationTests, path).not.toContain(COMPOSER_MENUS_E2E);
    }
    for (const path of ["packages/browserd/src/index.ts"]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toEqual([
        EMBEDDED_INTERACTION_VIEWER_E2E,
        SECRETS_FAKE_LOGIN_E2E,
      ]);
    }
  });

  test("composer keyboard regressions are CI-discovered for their production components and fixture", () => {
    expect(discoverTestFiles().e2e).toContain(COMPOSER_KEYBOARD_E2E);
    expect(usesBrowserRunner(COMPOSER_KEYBOARD_E2E)).toBe(true);
    expect(readFileSync("scripts/run-browser-e2e.ts", "utf8")).toContain(
      `"./${COMPOSER_KEYBOARD_E2E}"`,
    );
    for (const path of [
      COMPOSER_KEYBOARD_E2E,
      "apps/web/test/composer-keyboard.html",
      "apps/web/test/composer-keyboard-fixture.tsx",
      "apps/web/test/composer-keyboard-context.ts",
      "apps/web/test/composer-keyboard.vite.config.ts",
      "packages/react/src/app/components/composer-mobile-plus.tsx",
      "packages/react/src/app/components/composer-mobile-plus-panel.tsx",
      "packages/react/src/app/components/session/composer-menu-radio.tsx",
      "packages/react/src/app/components/session/new-session-settings-menu.tsx",
      "packages/react/src/app/components/session/sandbox-switcher.tsx",
      "packages/react/src/components/chat-composer.tsx",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(COMPOSER_KEYBOARD_E2E);
      expect(plan.unitTests, path).not.toContain(COMPOSER_KEYBOARD_E2E);
      expect(plan.integrationTests, path).not.toContain(COMPOSER_KEYBOARD_E2E);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(
      COMPOSER_KEYBOARD_E2E,
    );
  });

  test("composer focus handoff follows its real keyboard fixture without widening leaf plans", () => {
    expect(discoverTestFiles().e2e).toContain(COMPOSER_FOCUS_HANDOFF_E2E);
    expect(usesBrowserRunner(COMPOSER_FOCUS_HANDOFF_E2E)).toBe(true);
    expect(readFileSync("scripts/run-browser-e2e.ts", "utf8")).toContain(
      `"./${COMPOSER_FOCUS_HANDOFF_E2E}"`,
    );
    for (const path of [
      COMPOSER_FOCUS_HANDOFF_E2E,
      "apps/web/test/composer-keyboard.html",
      "apps/web/test/composer-keyboard-fixture.tsx",
      "apps/web/test/composer-keyboard-context.ts",
      "apps/web/test/composer-keyboard.vite.config.ts",
      "packages/react/src/app/components/composer-mobile-plus.tsx",
      "packages/react/src/app/components/composer-mobile-plus-panel.tsx",
      "packages/react/src/app/components/session/new-session-settings-menu.tsx",
      "packages/react/src/index.ts",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(COMPOSER_FOCUS_HANDOFF_E2E);
      expect(plan.unitTests, path).not.toContain(COMPOSER_FOCUS_HANDOFF_E2E);
      expect(plan.integrationTests, path).not.toContain(COMPOSER_FOCUS_HANDOFF_E2E);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).toEqual([
      EMBEDDED_INTERACTION_VIEWER_E2E,
      SECRETS_FAKE_LOGIN_E2E,
    ]);
  });

  test("first-send reveal follows the React timeline, its demo harness and test helpers without widening leaf plans", () => {
    expect(discoverTestFiles().e2e).toContain(FIRST_SEND_REVEAL_E2E);
    expect(usesBrowserRunner(FIRST_SEND_REVEAL_E2E)).toBe(true);
    expect(readFileSync("scripts/run-browser-e2e.ts", "utf8")).toContain(
      `"./${FIRST_SEND_REVEAL_E2E}"`,
    );
    expect(OPT_IN_TESTS[FIRST_SEND_REVEAL_E2E]).toBeUndefined();
    for (const path of [
      FIRST_SEND_REVEAL_E2E,
      "packages/react/demo/first-send-test.html",
      "packages/react/demo/first-send-test-harness.tsx",
      "packages/react/src/components/message-timeline.tsx",
      "packages/react/src/components/copy-button.tsx",
      "packages/react/src/timeline/own-send.ts",
      "packages/sdk/src/client.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(FIRST_SEND_REVEAL_E2E);
      expect(plan.unitTests, path).not.toContain(FIRST_SEND_REVEAL_E2E);
      expect(plan.integrationTests, path).not.toContain(FIRST_SEND_REVEAL_E2E);
    }
    for (const path of ["packages/browserd/src/index.ts", "apps/api/src/index.ts"]) {
      expect(createImpactPlan([path]).e2eTests, path).not.toContain(FIRST_SEND_REVEAL_E2E);
    }
  });

  test("connector account controls follow web dependencies without widening leaf plans", () => {
    for (const path of [
      CONNECTOR_ACCOUNTS_E2E,
      "apps/web/test/connector-menu.html",
      "apps/web/test/connector-menu-fixture.tsx",
      "packages/react/src/app/components/session-connectors-menu-body.tsx",
      "packages/react/src/app/components/capabilities/connection-account-picker.tsx",
      "packages/react/src/index.ts",
      "packages/testing/src/process.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode, path).toBe("focused");
      expect(plan.e2eTests, path).toContain(CONNECTOR_ACCOUNTS_E2E);
      expect(plan.unitTests, path).not.toContain(CONNECTOR_ACCOUNTS_E2E);
    }
    expect(createImpactPlan(["packages/browserd/src/index.ts"]).e2eTests).not.toContain(
      CONNECTOR_ACCOUNTS_E2E,
    );
  });

  test("account request observation stays in the native accounts lane", () => {
    const regression = "test/e2e/browser-account-request-observation.browser.e2e.ts";
    const plan = createImpactPlan([regression]);
    expect(plan.mode).toBe("focused");
    expect(plan.browserAcceptanceLanes).toEqual(["accounts"]);
    expect(plan.e2eTests).not.toContain(regression);
    expect(discoverTestFiles().e2e).not.toContain(regression);
    for (const path of [
      "test/e2e/browser-account-request-observation.ts",
      "test/e2e/browser-account-axe-diagnostics.ts",
      "test/e2e/browser-account-read-diagnostics.ts",
    ]) {
      const helper = createImpactPlan([path]);
      expect(helper.mode).toBe("focused");
      expect(helper.browserAcceptanceLanes).toContain("accounts");
      if (path === "test/e2e/browser-account-read-diagnostics.ts") {
        expect(helper.unitTests).toContain("test/e2e/browser-account-read-diagnostics.test.ts");
      }
    }
  });

  test("the desktop window bar helper selects every browser test that uses it", () => {
    const plan = createImpactPlan(["test/e2e/desktop-window-bar.ts"]);
    expect(plan.mode).toBe("focused");
    for (const path of [
      "test/e2e/artifact-desktop.browser.e2e.ts",
      "test/e2e/desktop-corner.browser.e2e.ts",
      "test/e2e/desktop-rail.browser.e2e.ts",
      "test/e2e/session-sidebar.browser.e2e.ts",
      "test/e2e/signed-out-page.browser.e2e.ts",
    ]) {
      expect(plan.e2eTests).toContain(path);
    }
  });

  test("Personal workspace accessibility coverage follows only its web dependency", () => {
    for (const path of [
      "apps/web/src/components/rail/switcher-block.tsx",
      "apps/web/src/components/rail/workspace-scope-nav.tsx",
      "apps/web/src/lib/workspace-scope-context.ts",
      "apps/web/test/personal-workspace-accessibility-fixture.ts",
    ]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode).toBe("focused");
      expect(plan.e2eTests).toContain(PERSONAL_WORKSPACE_ACCESSIBILITY_E2E);
    }

    for (const path of ["packages/browserd/src/index.ts"]) {
      const plan = createImpactPlan([path]);
      expect(plan.mode).toBe("focused");
      expect(plan.e2eTests).not.toContain(PERSONAL_WORKSPACE_ACCESSIBILITY_E2E);
    }
  });

  test("personal GitHub identity browser coverage follows only its web dependency", () => {
    const web = createImpactPlan(["apps/web/src/routes/capabilities.tsx"]);
    expect(web.e2eTests).toContain(PERSONAL_GITHUB_IDENTITY_E2E);

    for (const path of ["packages/browserd/src/index.ts"]) {
      expect(createImpactPlan([path]).e2eTests).not.toContain(PERSONAL_GITHUB_IDENTITY_E2E);
    }
  });

  test("artifact database migrations retain the full schema and service safety net", () => {
    const plan = createImpactPlan(["packages/db/drizzle/0191_editable_artifact_engine.sql"]);
    expect(plan.mode).toBe("full");
    expect(plan.affectedPackages).toContain("@opengeni/db");
    expect(plan.unitTests).toContain("packages/db/test/editable-artifacts-postgres.test.ts");
    expect(plan.integrationTests).toContain("test/integration/db.integration.ts");
    for (const path of CURATED_ARTIFACT_BROWSER_E2E) expect(plan.e2eTests).not.toContain(path);
    expect(plan.buildPackages).toEqual(
      expect.arrayContaining(["@opengeni/db", "@opengeni/worker-bundle"]),
    );
  });

  test("capability details browser coverage follows web and catalog dependencies", () => {
    const browserTest = "test/e2e/capability-details.browser.e2e.ts";
    for (const path of [
      "packages/react/src/app/components/capabilities/detail-dialog.tsx",
      "apps/web/test/capability-details-fixture.tsx",
      "packages/react/src/connection-catalog.tsx",
      browserTest,
    ]) {
      expect(createImpactPlan([path]).e2eTests).toContain(browserTest);
    }
    for (const path of ["packages/browserd/src/index.ts"]) {
      expect(createImpactPlan([path]).e2eTests).not.toContain(browserTest);
    }
  });

  test("root test mappings and tier ownership are complete", () => {
    expect(() => assertRootTestDependencyMapComplete()).not.toThrow();
    expect(() => assertTestTierMapComplete()).not.toThrow();
    const tests = discoverTestFiles();
    expect(tests.integration.length).toBeGreaterThan(0);
    expect(tests.e2e).toEqual([
      "packages/react/test/decision-card-html.browser.e2e.ts",
      "packages/react/test/rolling-activity-reel.browser.e2e.ts",
      "packages/react/test/shimmer-text.browser.e2e.ts",
      "packages/react/test/stopped-reason.browser.e2e.ts",
      "packages/react/test/tailwind-bridge-host.browser.e2e.ts",
      "packages/react/test/timeline-search.browser.e2e.ts",
      "packages/runtime/test/litellm-gateway.e2e.ts",
      "test/e2e/admin-step-up-page-load.browser.e2e.ts",
      "test/e2e/agents.browser.e2e.ts",
      AI_GATEWAY_CONNECTION_E2E,
      "test/e2e/annotation-scroll.browser.e2e.ts",
      "test/e2e/appearance.browser.e2e.ts",
      "test/e2e/approval-press.browser.e2e.ts",
      "test/e2e/approval-room.browser.e2e.ts",
      "test/e2e/archived-chat-status.browser.e2e.ts",
      "test/e2e/artifact-desktop.browser.e2e.ts",
      ARTIFACT_LIBRARY_E2E,
      BROWSER_VIEWER_FIT_E2E,
      "test/e2e/browser.e2e.ts",
      "test/e2e/capabilities.browser.e2e.ts",
      "test/e2e/capability-catalog.browser.e2e.ts",
      "test/e2e/capability-details.browser.e2e.ts",
      "test/e2e/chat-media-entry.browser.e2e.ts",
      CLAUDE_SUBSCRIPTION_E2E,
      "test/e2e/code-editor.browser.e2e.ts",
      "test/e2e/codex-account.browser.e2e.ts",
      COMPACT_SESSION_VIEW_E2E,
      COMPOSER_FOCUS_HANDOFF_E2E,
      COMPOSER_KEYBOARD_E2E,
      COMPOSER_MENUS_E2E,
      "test/e2e/composer-pane.browser.e2e.ts",
      "test/e2e/composer-responsive.browser.e2e.ts",
      "test/e2e/connected-machine-removal.browser.e2e.ts",
      CONNECTOR_ACCOUNTS_E2E,
      "test/e2e/credits-insights.browser.e2e.ts",
      CRYPTO_RANDOM_UUID_E2E,
      "test/e2e/desktop-corner.browser.e2e.ts",
      "test/e2e/desktop-rail.browser.e2e.ts",
      "test/e2e/developer-settings.browser.e2e.ts",
      "test/e2e/embedded-artifact-viewer.browser.e2e.ts",
      EMBEDDED_INTERACTION_VIEWER_E2E,
      "test/e2e/error-branding.browser.e2e.ts",
      "test/e2e/external-vaults.e2e.ts",
      FAILED_SESSION_RECOVERY_E2E,
      FIRST_SEND_REVEAL_E2E,
      "test/e2e/fleet-policy.browser.e2e.ts",
      "test/e2e/form-page-footer.browser.e2e.ts",
      IOS_PURCHASE_PRESENTATION_E2E,
      "test/e2e/lossless-message.browser.e2e.ts",
      "test/e2e/machine-card.browser.e2e.ts",
      "test/e2e/managed-actor-response.browser.e2e.ts",
      "test/e2e/meeting-sticky-bars.browser.e2e.ts",
      "test/e2e/member-connection-access.browser.e2e.ts",
      MODAL_LAYER_E2E,
      "test/e2e/new-conversation.browser.e2e.ts",
      "test/e2e/onepassword-catalog.browser.e2e.ts",
      ORGANIZATION_RECOVERY_E2E,
      ORGANIZATION_WORKSPACE_ADMINISTRATION_E2E,
      PERSONAL_GITHUB_IDENTITY_E2E,
      PERSONAL_RESOURCE_ATTACHMENTS_E2E,
      PERSONAL_WORKSPACE_ACCESSIBILITY_E2E,
      "test/e2e/plugin-discovery.browser.e2e.ts",
      "test/e2e/plugin-removal.browser.e2e.ts",
      PREVIEW_LOADING_E2E,
      "test/e2e/project-profile.browser.e2e.ts",
      "test/e2e/project-rename.browser.e2e.ts",
      "test/e2e/react-compiled-css.browser.e2e.ts",
      "test/e2e/react-demo-mobile.browser.e2e.ts",
      RESTORED_ATTACHMENT_PREVIEW_E2E,
      "test/e2e/secrets-fake-login-suite.browser.e2e.ts",
      "test/e2e/secrets-fake-login.browser.e2e.ts",
      "test/e2e/session-artifact-navigation.browser.e2e.ts",
      "test/e2e/session-capability-cards.browser.e2e.ts",
      "test/e2e/session-conversation-controller.browser.e2e.ts",
      "test/e2e/session-header.browser.e2e.ts",
      "test/e2e/session-lazy-panels.browser.e2e.ts",
      SESSION_LOADING_STARTUP_E2E,
      SESSION_RAIL_ROW_METADATA_E2E,
      SESSION_RELAY_HEADERS_E2E,
      SESSION_SIDEBAR_E2E,
      SESSION_SKILL_REVIEW_E2E,
      "test/e2e/session-usage-limit.browser.e2e.ts",
      SETUP_ACCOUNT_TOKEN_E2E,
      "test/e2e/sidebar-context-menu.browser.e2e.ts",
      "test/e2e/signed-out-page.browser.e2e.ts",
      SITE_CONVERSATIONS_E2E,
      "test/e2e/site-navigation.browser.e2e.ts",
      "test/e2e/site-ui-visual-quality.browser.e2e.ts",
      "test/e2e/skill-review.browser.e2e.ts",
      "test/e2e/slack-access-link.browser.e2e.ts",
      "test/e2e/slack-installation-binding.browser.e2e.ts",
      "test/e2e/slack-settings.browser.e2e.ts",
      "test/e2e/teams-approval.browser.e2e.ts",
      "test/e2e/text-surfaces.browser.e2e.ts",
      "test/e2e/transcription.browser.e2e.ts",
      "test/e2e/usage-allowances.browser.e2e.ts",
      "test/e2e/voice-recording-storage.browser.e2e.ts",
      "test/e2e/workspace-pause-timers.browser.e2e.ts",
      WORKSPACE_SWITCHER_TRIGGER_E2E,
    ]);
    expect(tests.e2e).not.toContain("test/e2e/codex-overview.e2e.ts");
    expect(OPT_IN_TESTS["test/e2e/codex-overview.e2e.ts"]).toContain("browser-acceptance");
    expect(tests.e2e).not.toContain(TIMELINE_SCROLL_BROWSER_E2E);
    expect(OPT_IN_TESTS[TIMELINE_SCROLL_BROWSER_E2E]).toContain("browser-acceptance");
    expect(tests.e2e).not.toContain(TIMELINE_TIP_FOLLOW_BROWSER_E2E);
    expect(OPT_IN_TESTS[TIMELINE_TIP_FOLLOW_BROWSER_E2E]).toContain("browser-acceptance");
    expect(tests.e2e).not.toContain(TIMELINE_EXCHANGE_FOLD_BROWSER_E2E);
    expect(OPT_IN_TESTS[TIMELINE_EXCHANGE_FOLD_BROWSER_E2E]).toContain("browser-acceptance");
    expect(tests.e2e).not.toContain("test/e2e/organization-onboarding-acceptance.e2e.ts");
    expect(OPT_IN_TESTS["test/e2e/organization-onboarding-acceptance.e2e.ts"]).toContain(
      "onboarding",
    );
    expect(tests.e2e).not.toContain("test/e2e/browser-accounts-acceptance.e2e.ts");
    expect(OPT_IN_TESTS["test/e2e/browser-accounts-acceptance.e2e.ts"]).toContain(
      "account-acceptance",
    );
    expect(tests.e2e).not.toContain("test/e2e/opstream-runner.e2e.ts");
  });

  test("a changed E2E test stays out of the unit tier", () => {
    const path = "test/e2e/slack-installation-binding.browser.e2e.ts";
    const plan = createImpactPlan([path]);

    expect(plan.mode).toBe("focused");
    expect(plan.e2eTests).toContain(path);
    expect(plan.unitTests).not.toContain(path);
  });

  test("full plans exhaustively own discovered tests and buildable projects", () => {
    const plan = createImpactPlan([], { forceFull: true });
    const tests = discoverTestFiles();
    expect(plan.unitTests).toEqual(tests.unit);
    expect(plan.integrationTests).toEqual(tests.integration);
    expect(plan.e2eTests).toEqual(tests.e2e);
    expect(plan.browserAcceptanceLanes).toEqual([
      "accounts",
      "interaction",
      "knowledge",
      "onboarding",
      "workbench",
    ]);
    expect(plan.artifactRuntimeRequired).toBe(true);
    expect(plan.typecheckProjects).toEqual(typecheckProjects());
    expect(plan.typecheckProjects).toEqual(
      expect.arrayContaining(["scripts/ci", "scripts/operator", "scripts/release"]),
    );
    expect(plan.buildPackages).toEqual(
      expect.arrayContaining(["@opengeni/sdk", "@opengeni/react"]),
    );
  });

  test("written-plan console output is bounded to counts instead of echoing the full plan", () => {
    const plan = createImpactPlan([], { forceFull: true });
    const summary = impactPlanConsoleSummary(plan, "impact-plan.json");
    expect(summary.length).toBeLessThan(512);
    expect(summary).toContain(`unit=${plan.unitTests.length}`);
    expect(summary).toContain(`integration=${plan.integrationTests.length}`);
    expect(summary).toContain(`browser=${plan.browserAcceptanceLanes.length}`);
    expect(summary).toContain("output=impact-plan.json");
    expect(summary).not.toContain(plan.unitTests[0]!);
  });

  test("renames and copies retain both dependency boundaries", () => {
    expect(
      parseGitNameStatus(
        "R100\0packages/sdk/src/old.ts\0packages/react/src/new.tsx\0C087\0packages/db/src/a.ts\0packages/core/src/b.ts\0",
      ),
    ).toEqual([
      "packages/core/src/b.ts",
      "packages/db/src/a.ts",
      "packages/react/src/new.tsx",
      "packages/sdk/src/old.ts",
    ]);
    expect(() => parseGitNameStatus("R100\0packages/sdk/src/old.ts\0")).toThrow(
      "missing destination",
    );
  });
});

describe("deterministic bounded execution", () => {
  test("shards are deterministic, disjoint, and exhaustive", () => {
    const files = discoverTestFiles().unit.slice(0, 31);
    const first = deterministicShards(process.cwd(), files, 4);
    const second = deterministicShards(process.cwd(), [...files].reverse(), 4);
    expect(second).toEqual(first);
    expect(first.flat().sort()).toEqual([...files].sort());
    expect(new Set(first.flat()).size).toBe(files.length);
  });

  test("batching rejects unsafe sizes and preserves order", () => {
    expect(deterministicFileBatches(["a", "b", "c"], 2)).toEqual([["a", "b"], ["c"]]);
    expect(() => deterministicFileBatches(["a"], 0)).toThrow("positive integer");
  });

  test("process-global tests are isolated and custom suffixes are explicit", () => {
    expect(fileUsesProcessGlobalTestState(process.cwd(), "apps/web/src/App.test.ts")).toBe(true);
    expect(fileUsesProcessGlobalTestState(process.cwd(), "packages/sdk/test/client.test.ts")).toBe(
      false,
    );
    expect(explicitBunTestPath("test/integration/api.integration.ts")).toBe(
      "./test/integration/api.integration.ts",
    );
    expect(explicitBunTestPath("./test/e2e/browser.e2e.ts")).toBe("./test/e2e/browser.e2e.ts");
  });

  test("browser runner selection includes ordinary and named browser suites", () => {
    expect(usesBrowserRunner("test/e2e/browser.e2e.ts")).toBe(true);
    expect(usesBrowserRunner("test/e2e/codex-overview.e2e.ts")).toBe(true);
    expect(usesBrowserRunner(PERSONAL_WORKSPACE_ACCESSIBILITY_E2E)).toBe(true);
    expect(usesBrowserRunner("test/e2e/queue-surface.browser.e2e.ts")).toBe(true);
    expect(usesBrowserRunner("test/e2e/sandbox.e2e.ts")).toBe(false);
  });

  test("test environments scrub ambient Opengeni state and preserve only fail-closed DB intent", () => {
    expect(
      sanitizedTestEnvironment({
        PATH: "/bin",
        OPENGENI_API_KEY: "secret",
        OPENGENI_REQUIRE_REAL_DB: "1",
      }),
    ).toEqual({
      PATH: "/bin",
      NODE_ENV: "test",
      OPENGENI_TEST_HERMETIC: "1",
      OPENGENI_REQUIRE_REAL_DB: "1",
    });
    expect(sanitizedTestEnvironment({ OPENGENI_OTHER: "value" })).toEqual({
      NODE_ENV: "test",
      OPENGENI_TEST_HERMETIC: "1",
    });
  });

  test("missing or stale timing evidence falls back to source-byte planning", () => {
    const resolution = integrationShardWeights(process.cwd());
    expect(resolution.mode).toBe("source-bytes");
    expect(resolution.weights).toBeNull();
    expect(resolution.profileSha256).toBeNull();
    expect(resolution.reason.length).toBeGreaterThan(0);
  });

  test("one-file runners preserve canonical serial Bun semantics", () => {
    for (const path of ["scripts/ci/run-unit-shard.ts", "scripts/ci/run-test-shard.ts"]) {
      const source = readFileSync(path, "utf8");
      expect(source).not.toContain('"--parallel=1"');
      expect(source).not.toContain('"--isolate"');
      expect(source).toContain("--max-concurrency=${budget.concurrency}");
      expect(source).toContain('"--no-env-file"');
    }
    expect(readFileSync("scripts/run-browser-e2e.ts", "utf8")).toContain('"--no-env-file"');
  });
});

function requiredResult(
  input: Record<string, { result: string }>,
  options: {
    event: "pull_request" | "push" | "schedule" | "workflow_dispatch";
    mode: "docs" | "focused" | "full";
    unit: number;
    integration: number;
    e2e: number;
    browser: number;
    browserdRealE2e?: boolean;
    artifactRuntime: boolean;
    build: number;
    bakeImages?: boolean;
    preImage?: boolean;
    attested?: boolean | undefined;
    faultInjection?: boolean;
  },
): boolean {
  const result = spawnSync(
    "jq",
    [
      "-e",
      "--arg",
      "event",
      options.event,
      "--arg",
      "mode",
      options.mode,
      "--argjson",
      "unit",
      String(options.unit),
      "--argjson",
      "integration",
      String(options.integration),
      "--argjson",
      "e2e",
      String(options.e2e),
      "--argjson",
      "browser",
      String(options.browser),
      "--argjson",
      "browserdRealE2e",
      String(options.browserdRealE2e ?? options.mode === "full"),
      "--argjson",
      "artifactRuntime",
      String(options.artifactRuntime),
      "--argjson",
      "bakeImages",
      String(options.bakeImages ?? options.mode === "full"),
      "--argjson",
      "build",
      String(options.build),
      "--argjson",
      "preImage",
      String(options.preImage ?? false),
      // Omitted for old callers: the filter defaults to the unattested rules.
      ...(options.attested === undefined
        ? []
        : ["--argjson", "attested", String(options.attested)]),
      ...(options.faultInjection === undefined
        ? []
        : ["--argjson", "faultInjection", String(options.faultInjection)]),
      "-f",
      "scripts/ci/required-results.jq",
    ],
    { input: JSON.stringify(input), encoding: "utf8" },
  );
  return result.status === 0;
}

describe("orchestrator fault-injection selection", () => {
  test("only orchestrator, orchestrator migration and harness changes (or an unknown set) require it", () => {
    for (const path of [
      "packages/orchestrator/src/sessions/coordinator.ts",
      "apps/worker/src/orchestrator/runtime.ts",
      "apps/api/src/orchestrator/workflow-client.ts",
      "packages/db/drizzle/2013_orchestrator_sessions.sql",
      "packages/db/drizzle/2015_scheduled_task_orchestration.sql",
      "test/fault-injection/run.ts",
    ])
      expect(createImpactPlan([path]).faultInjectionRequired).toBe(true);
    for (const path of [
      "packages/browserd/src/index.ts",
      "apps/web/src/main.tsx",
      "docs/postgres-orchestrator.md",
      // A global fence makes the plan full, but not the fault-injection lane.
      "bun.lock",
    ])
      expect(createImpactPlan([path]).faultInjectionRequired).toBe(false);
    // A batch or main push: full plan, selected by its changed files.
    expect(
      createImpactPlan(["apps/web/src/main.tsx"], { forceFull: true }).faultInjectionRequired,
    ).toBe(false);
    expect(
      createImpactPlan(["packages/orchestrator/src/index.ts"], { forceFull: true })
        .faultInjectionRequired,
    ).toBe(true);
    // No trustworthy change set fails closed.
    expect(createImpactPlan([], { forceFull: true }).faultInjectionRequired).toBe(true);
  });

  test("orchestrator code outside its directories and migrations touching its tables require it", () => {
    for (const path of [
      // Imports the orchestrator (a type import counts) or its directory.
      "apps/worker/src/index.ts",
      "apps/api/src/index.ts",
      "apps/worker/src/turn-task-queue-reader.ts",
      "scripts/operator/orchestrator-workspace-engine.ts",
      // Shared with the background workflows.
      "packages/core/src/orchestrator-workflows.ts",
      "packages/core/src/workflow-activity-options.ts",
      // Names an orchestrator table.
      "packages/db/src/orchestrator-jobs.ts",
      "packages/db/src/provision-roles/job-queue.ts",
      "packages/db/src/scheduled-task-fire-state.ts",
      // A migration selected by what it touches, not its name.
      "packages/db/drizzle/1894_scheduled_task_fire_state.sql",
    ])
      expect([path, createImpactPlan([path]).faultInjectionRequired]).toEqual([path, true]);
    for (const path of [
      // (packages/db/src/index.ts reads scheduled_task_fire_state since main's #8936.)
      "packages/db/src/raw-rows.ts",
      "packages/db/drizzle/0977_baseline_01.sql",
      // Tests that use the orchestrator do not change it; CI planning names its tables.
      "test/integration/worker-restart.integration.ts",
      "scripts/operator/orchestrator-workspace-engine.test.ts",
      "scripts/ci/impact.ts",
    ])
      expect([path, createImpactPlan([path]).faultInjectionRequired]).toEqual([path, false]);
  });

  test("every source file that imports @opengeni/orchestrator requires it", () => {
    const importers = spawnSync(
      "git",
      ["grep", "-lE", "[\"']@opengeni/orchestrator[\"'/]", "--", "apps", "packages", "scripts"],
      { encoding: "utf8" },
    )
      .stdout.split("\n")
      .filter(
        (path) =>
          /\.tsx?$/.test(path) &&
          !/(?:^|\/)test\/|\.(?:test|integration)\.tsx?$|^scripts\/ci\//.test(path),
      );
    expect(importers).toContain("apps/worker/src/index.ts");
    for (const path of importers)
      expect([path, createImpactPlan([path]).faultInjectionRequired]).toEqual([path, true]);
  });

  test("required-results requires the lane only when selected", () => {
    const lanes = {
      plan: { result: "success" },
      "source-contracts": { result: "success" },
      "unit-shards": { result: "success" },
      "integration-shards": { result: "success" },
      "integration-shards-postgres-orchestrator": { result: "success" },
      "e2e-shards": { result: "success" },
      "artifact-runtime": { result: "skipped" },
      "test-suite": { result: "success" },
      "sandbox-acceptance": { result: "success" },
      "browser-acceptance": { result: "skipped" },
      "browserd-real-e2e": { result: "skipped" },
      "package-contracts": { result: "skipped" },
      deployment: { result: "success" },
      images: { result: "skipped" },
    };
    const options = {
      event: "pull_request" as const,
      mode: "focused" as const,
      unit: 1,
      integration: 1,
      e2e: 1,
      browser: 0,
      browserdRealE2e: false,
      artifactRuntime: false,
      build: 0,
      bakeImages: false,
    };
    const skipped = { ...lanes, "orchestrator-fault-injection": { result: "skipped" } };
    const passed = { ...lanes, "orchestrator-fault-injection": { result: "success" } };
    const failed = { ...lanes, "orchestrator-fault-injection": { result: "failure" } };
    expect(requiredResult(skipped, { ...options, faultInjection: false })).toBe(true);
    expect(requiredResult(passed, { ...options, faultInjection: false })).toBe(false);
    expect(requiredResult(passed, { ...options, faultInjection: true })).toBe(true);
    expect(requiredResult(skipped, { ...options, faultInjection: true })).toBe(false);
    expect(requiredResult(failed, { ...options, faultInjection: true })).toBe(false);
    // An old caller without the argument keeps the every-non-docs rule.
    expect(requiredResult(passed, options)).toBe(true);
    expect(requiredResult(skipped, options)).toBe(false);
  });
});

describe("workflow fail-closed contracts", () => {
  test("required-results accepts exact selected/skipped topology and rejects missing success", () => {
    const full = {
      plan: { result: "success" },
      "source-contracts": { result: "success" },
      "unit-shards": { result: "success" },
      "integration-shards": { result: "success" },
      "integration-shards-postgres-orchestrator": { result: "success" },
      "e2e-shards": { result: "success" },
      "artifact-runtime": { result: "success" },
      "test-suite": { result: "success" },
      "sandbox-acceptance": { result: "success" },
      "browser-acceptance": { result: "success" },
      "browserd-real-e2e": { result: "success" },
      "package-contracts": { result: "success" },
      deployment: { result: "success" },
      images: { result: "success" },
    };
    expect(
      requiredResult(full, {
        event: "pull_request",
        mode: "full",
        unit: 1,
        integration: 1,
        e2e: 1,
        browser: 1,
        artifactRuntime: true,
        build: 1,
      }),
    ).toBe(true);
    expect(
      requiredResult(
        { ...full, "integration-shards": { result: "failure" } },
        {
          event: "pull_request",
          mode: "full",
          unit: 1,
          integration: 1,
          e2e: 1,
          browser: 1,
          artifactRuntime: true,
          build: 1,
        },
      ),
    ).toBe(false);
    expect(
      requiredResult(
        { ...full, "integration-shards-postgres-orchestrator": { result: "failure" } },
        {
          event: "pull_request",
          mode: "full",
          unit: 1,
          integration: 1,
          e2e: 1,
          browser: 1,
          artifactRuntime: true,
          build: 1,
        },
      ),
    ).toBe(false);
    expect(
      requiredResult(
        { ...full, "browserd-real-e2e": { result: "skipped" } },
        {
          event: "pull_request",
          mode: "focused",
          unit: 1,
          integration: 1,
          e2e: 1,
          browser: 1,
          browserdRealE2e: true,
          artifactRuntime: true,
          build: 1,
        },
      ),
    ).toBe(false);
    expect(
      requiredResult(
        {
          ...full,
          "unit-shards": { result: "skipped" },
          "integration-shards": { result: "skipped" },
          "integration-shards-postgres-orchestrator": { result: "skipped" },
          "e2e-shards": { result: "skipped" },
          "artifact-runtime": { result: "skipped" },
          "test-suite": { result: "skipped" },
          "sandbox-acceptance": { result: "skipped" },
          "browser-acceptance": { result: "skipped" },
          "browserd-real-e2e": { result: "skipped" },
          "package-contracts": { result: "skipped" },
          deployment: { result: "skipped" },
          images: { result: "skipped" },
        },
        {
          event: "pull_request",
          mode: "docs",
          unit: 0,
          integration: 0,
          e2e: 0,
          browser: 0,
          artifactRuntime: false,
          build: 0,
        },
      ),
    ).toBe(true);
    expect(
      requiredResult(
        {
          ...full,
          "browser-acceptance": { result: "skipped" },
          "browserd-real-e2e": { result: "skipped" },
          "artifact-runtime": { result: "skipped" },
          images: { result: "skipped" },
        },
        {
          event: "pull_request",
          mode: "focused",
          unit: 1,
          integration: 1,
          e2e: 1,
          browser: 0,
          artifactRuntime: false,
          build: 1,
        },
      ),
    ).toBe(true);
  });

  test("docs main pushes require image evidence but skip unselected tests", () => {
    const options: Parameters<typeof requiredResult>[1] = {
      event: "push",
      mode: "docs",
      unit: 0,
      integration: 0,
      e2e: 0,
      browser: 0,
      artifactRuntime: true,
      build: 0,
      bakeImages: true,
    };
    const results = Object.fromEntries(
      ["plan", "source-contracts", "artifact-runtime", "deployment", "images"].map((name) => [
        name,
        { result: "success" },
      ]),
    );
    for (const name of [
      "unit-shards",
      "integration-shards",
      "integration-shards-postgres-orchestrator",
      "e2e-shards",
      "test-suite",
      "sandbox-acceptance",
      "browser-acceptance",
      "browserd-real-e2e",
      "package-contracts",
    ]) {
      results[name] = { result: "skipped" };
    }
    expect(requiredResult(results, options)).toBe(true);
    for (const name of ["source-contracts", "artifact-runtime", "deployment", "images"]) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(requiredResult({ ...results, [name]: { result } }, options)).toBe(false);
      }
    }
    expect(requiredResult({ ...results, "test-suite": { result: "failure" } }, options)).toBe(
      false,
    );
    expect(requiredResult(results, { ...options, mode: "focused" })).toBe(false);
  });

  test("a Batch-attested main push requires skipped test lanes and real artifacts", () => {
    const lanes = [
      "source-contracts",
      "unit-shards",
      "integration-shards",
      "integration-shards-postgres-orchestrator",
      "e2e-shards",
      "test-suite",
      "sandbox-acceptance",
      "browser-acceptance",
      "browserd-real-e2e",
      "package-contracts",
    ];
    const results: Record<string, { result: string }> = {
      plan: { result: "success" },
      "artifact-runtime": { result: "success" },
      deployment: { result: "success" },
      images: { result: "success" },
      ...Object.fromEntries(lanes.map((name) => [name, { result: "skipped" }])),
    };
    const options: Parameters<typeof requiredResult>[1] = {
      event: "push",
      mode: "full",
      unit: 900,
      integration: 20,
      e2e: 10,
      browser: 4,
      artifactRuntime: true,
      build: 30,
      attested: true,
    };
    expect(requiredResult(results, options)).toBe(true);
    // The same skipped lanes are a failure for an ordinary or omitted-attestation run.
    expect(requiredResult(results, { ...options, attested: false })).toBe(false);
    expect(requiredResult(results, { ...options, attested: undefined })).toBe(false);
    // A lane that ran (even green) means the run was not uniformly attested.
    for (const name of lanes)
      for (const result of ["success", "failure", "cancelled"])
        expect(requiredResult({ ...results, [name]: { result } }, options)).toBe(false);
    for (const name of ["plan", "artifact-runtime", "deployment", "images"])
      for (const result of ["failure", "cancelled", "skipped"])
        expect(requiredResult({ ...results, [name]: { result } }, options)).toBe(false);
    for (const extra of [
      { event: "pull_request" as const },
      { event: "schedule" as const },
      { event: "workflow_dispatch" as const },
      { mode: "focused" as const },
      { bakeImages: false },
    ])
      expect(requiredResult(results, { ...options, ...extra })).toBe(false);
    const { images: _images, ...preImage } = results;
    expect(requiredResult(preImage, { ...options, preImage: true })).toBe(true);
    expect(requiredResult(results, { ...options, preImage: true })).toBe(false);
  });

  test("pre-image validation requires every non-image lane exactly and never sees images", () => {
    const lanes = [
      "plan",
      "source-contracts",
      "unit-shards",
      "integration-shards",
      "integration-shards-postgres-orchestrator",
      "e2e-shards",
      "artifact-runtime",
      "test-suite",
      "sandbox-acceptance",
      "browser-acceptance",
      "browserd-real-e2e",
      "package-contracts",
      "deployment",
    ];
    const full = Object.fromEntries(lanes.map((name) => [name, { result: "success" }]));
    const options: Parameters<typeof requiredResult>[1] = {
      event: "push",
      mode: "full",
      unit: 1,
      integration: 1,
      e2e: 1,
      browser: 1,
      artifactRuntime: true,
      build: 1,
      bakeImages: true,
      preImage: true,
    };
    expect(requiredResult(full, options)).toBe(true);
    // Every lane a full main push selects must have succeeded: a failure, a
    // cancellation or a skip of a selected lane stops the release image.
    for (const name of lanes) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(requiredResult({ ...full, [name]: { result } }, options), `${name}/${result}`).toBe(
          false,
        );
      }
    }
    // A missing lane result is never treated as success.
    for (const name of lanes) {
      const { [name]: _omitted, ...missing } = full;
      expect(requiredResult(missing, options), `${name}/missing`).toBe(false);
    }
    // The gate runs before any image job; an image result in its input means
    // the topology changed and fails closed.
    expect(requiredResult({ ...full, images: { result: "success" } }, options)).toBe(false);
    // The final aggregate is unchanged: without preImage, images stay required.
    expect(requiredResult(full, { ...options, preImage: false })).toBe(false);
    expect(
      requiredResult({ ...full, images: { result: "success" } }, { ...options, preImage: false }),
    ).toBe(true);

    // A docs main push still bakes images; unselected test lanes must be skipped.
    const docsOptions = {
      ...options,
      mode: "docs" as const,
      unit: 0,
      integration: 0,
      e2e: 0,
      browser: 0,
      build: 0,
    };
    const docs = { ...full };
    for (const name of [
      "unit-shards",
      "integration-shards",
      "integration-shards-postgres-orchestrator",
      "e2e-shards",
      "test-suite",
      "sandbox-acceptance",
      "browser-acceptance",
      "browserd-real-e2e",
      "package-contracts",
    ]) {
      docs[name] = { result: "skipped" };
    }
    expect(requiredResult(docs, { ...docsOptions, browserdRealE2e: false })).toBe(true);
    for (const name of ["source-contracts", "artifact-runtime", "deployment"]) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        expect(
          requiredResult(
            { ...docs, [name]: { result } },
            { ...docsOptions, browserdRealE2e: false },
          ),
          `docs/${name}/${result}`,
        ).toBe(false);
      }
    }
  });

  test("CI preserves trusted admission while planning candidate jobs from the exact head", () => {
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    const admission = ci.slice(ci.indexOf("  automation-admission:"), ci.indexOf("  plan:"));
    expect(admission).toContain("ref: ${{ github.sha }}");
    expect(admission).toContain("bun-version-file: .bun-version");
    expect(admission).not.toMatch(/\bbun-version:\s*\d/u);
    expect(ci).toContain("  plan:\n    name: Explain change impact");
    expect(ci).toContain(
      "ref: ${{ github.event_name == 'workflow_dispatch' && inputs.automation_head_sha || github.event.pull_request.head.sha || github.sha }}",
    );
    expect(ci).toContain("bun-version-file: .bun-version");
    expect(ci).toContain('bun scripts/ci/impact.ts --base "$BASE_SHA" --head "$HEAD_SHA"');
    expect(ci).toContain("bun scripts/ci/impact.ts --full --output impact-plan.json");
    expect(ci).toContain('bun scripts/ci/impact.ts --base "$BEFORE" --head "$HEAD"');
    expect(ci).toContain("bake_images");
    expect(ci).not.toContain("jq . impact-plan.json");
    expect(ci).toContain("changedCount:(.changedFiles|length)");

    const sourceContracts = ci.slice(
      ci.indexOf("  source-contracts:"),
      ci.indexOf("  unit-shards:"),
    );
    expect(sourceContracts).toContain("path: ${{ runner.temp }}/ci-impact-plan");
    expect(sourceContracts).toContain("--plan ${{ runner.temp }}/ci-impact-plan/impact-plan.json");
    expect(sourceContracts).not.toContain("--plan impact-plan.json");
    const freshness = sourceContracts.indexOf(
      "run: bun scripts/generate-site-browser-runtime.ts --check",
    );
    expect(freshness).toBeGreaterThan(sourceContracts.indexOf("bun install --frozen-lockfile"));
    expect(freshness).toBeLessThan(
      sourceContracts.indexOf("- name: Validate changeset release plan"),
    );
    expect(freshness).toBeLessThan(sourceContracts.indexOf("- name: Profile impacted TypeScript"));
    expect(freshness).toBeLessThan(
      sourceContracts.indexOf("- name: Run exactly the explained source guards"),
    );
  });

  test("CI runs every session-search case with real database evidence", () => {
    // ci.yml and pr-ci.yml both call this reusable browser acceptance job.
    const ci = readFileSync(".github/workflows/ci-browser-acceptance.yml", "utf8");
    const step = ci.slice(
      ci.indexOf("      - name: Compact session-search header browser acceptance"),
      ci.indexOf("      - name: Queue surface browser acceptance"),
    );
    expect(step).toContain("matrix.lane == 'interaction'");
    expect(step).toContain('OPENGENI_REQUIRE_REAL_DB: "1"');
    // The whole file runs: a name filter here once left nine of its tests unrun.
    expect(step).not.toContain("--test-name-pattern");
    expect(step).toContain("./test/e2e/session-search.browser.e2e.ts");
    expect(ci).toContain("name: session-search-header-evidence");
    expect(ci).toContain("path: /tmp/session-search-header-evidence");
  });

  test("CI retains exact aggregate names and every current release/image lane", () => {
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    expect(ci).toContain("name: Typecheck and unit tests");
    expect(ci).toContain("name: Workload image builds");
    expect(ci).toContain("name: Admit automation Version PR");
    expect(ci).toContain("name: Report exact-head automation CI");
    expect(ci).toContain("name: Deployment artifacts");
    expect(ci).toContain("uses: ./.github/workflows/ci-browser-acceptance.yml");
    expect(readFileSync(".github/workflows/ci-browser-acceptance.yml", "utf8")).toContain(
      "name: Browser and visual acceptance",
    );
    expect(ci).toContain("name: Real-service and recovery tests");
    expect(ci).toContain("name: Package and bundle contracts");
    expect(ci).toContain("name: React Native Metro to Hermes session bundle");
    expect(ci).toContain("run: bun run test:react-native-hermes-bundle");
    expect(ci).toContain("api_digest: ${{ steps.api_image.outputs.digest }}");
    expect(ci).toContain("worker_digest: ${{ steps.worker_image.outputs.digest }}");
    expect(ci).toContain("web_digest: ${{ steps.web_image.outputs.digest }}");
    expect(ci).toContain("relay_digest: ${{ steps.relay_image.outputs.digest }}");
    expect(ci).toContain("sandbox_digest: ${{ steps.sandbox_image.outputs.digest }}");
    expect(ci).toContain("canary-images-${{ github.sha }}");
  });

  test("selected CI work is profiled and memory bounded", () => {
    const ci = readFileSync(".github/workflows/ci.yml", "utf8");
    for (const script of [
      "run-typecheck-plan.ts",
      "run-guards-plan.ts",
      "run-unit-shard.ts",
      "run-test-shard.ts",
      "run-build-plan.ts",
    ]) {
      expect(ci).toContain(`scripts/ci/${script}`);
    }
    expect(ci.match(/scripts\/ci\/profile-command\.ts/g)?.length ?? 0).toBeGreaterThanOrEqual(6);
    expect(ci).toContain("scripts/ci/required-results.jq");
    expect(ci).toContain("scripts/ci/resource-budget.test.ts");
    expect(ci).toContain("scripts/ci/profile-command.test.ts");
  });
});
