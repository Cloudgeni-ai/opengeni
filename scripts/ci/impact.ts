#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ensureDiffBlobs } from "./git-blobs";

import {
  createWorkspaceGraph,
  discoverTestFiles,
  assertTestTierMapComplete,
  transitiveDependents,
  typecheckProjects,
  workspaceForPath,
  type WorkspaceGraph,
} from "./workspace";
import {
  changesetIgnoreSet,
  isPublishedPackageName,
  publishedPackageOfSpecifier,
} from "../publishable-workspaces";

export type ImpactReason = { path: string; reason: string };
export type BrowserAcceptanceLane =
  | "accounts"
  | "interaction"
  | "knowledge"
  | "onboarding"
  | "workbench";
export type ImpactPlan = {
  schemaVersion: 1;
  mode: "focused" | "full" | "docs";
  base: string | null;
  head: string | null;
  changedFiles: string[];
  affectedPackages: string[];
  typecheckProjects: string[];
  unitTests: string[];
  integrationTests: string[];
  e2eTests: string[];
  browserAcceptanceLanes: BrowserAcceptanceLane[];
  artifactRuntimeRequired: boolean;
  /**
   * The Postgres orchestrator fault-injection lane runs (and blocks) only for
   * a change to the orchestrator, its migrations or the harness, or when the
   * changed-file set is unknown.
   */
  faultInjectionRequired: boolean;
  buildPackages: string[];
  exampleBuildProjects: string[];
  guards: string[];
  reasons: ImpactReason[];
};

export function impactPlanConsoleSummary(plan: ImpactPlan, outputPath: string): string {
  return [
    `[impact] mode=${plan.mode}`,
    `changed=${plan.changedFiles.length}`,
    `affected=${plan.affectedPackages.length}`,
    `typecheck=${plan.typecheckProjects.length}`,
    `unit=${plan.unitTests.length}`,
    `integration=${plan.integrationTests.length}`,
    `e2e=${plan.e2eTests.length}`,
    `browser=${plan.browserAcceptanceLanes.length}`,
    `artifactRuntime=${plan.artifactRuntimeRequired}`,
    `faultInjection=${plan.faultInjectionRequired}`,
    `build=${plan.buildPackages.length}`,
    `examples=${plan.exampleBuildProjects.length}`,
    `guards=${plan.guards.length}`,
    `reasons=${plan.reasons.length}`,
    `output=${outputPath}`,
  ].join(" ");
}

const GLOBAL_FENCES = [
  /^\.bun-version$/,
  // A changeset note only feeds the release plan, which source contracts
  // validate on every run; changeset configuration still fences.
  /^\.changeset\/(?![^/]+\.md$)/,
  /^\.github\//,
  /^\.dockerignore$/,
  /^\.npmrc$/,
  /^bunfig\.toml$/,
  /^bun\.lock$/,
  /^package\.json$/,
  /^tsconfig(?:\.|$)/,
  /^\.ox(?:fmt|lint)/,
  /^docker\//,
  /^deploy\//,
  /^scripts\/ci\//,
  /^scripts\/build-publishable-packages\.ts$/,
  /^scripts\/publish-closure-guard\.ts$/,
  /^scripts\/publishable-workspaces\.ts$/,
  /^scripts\/release-publish\.sh$/,
  /^scripts\/rewrite-(?:entry-points|workspace-deps)\.ts$/,
];
const GENERATED_FENCES = [
  /^agent\/proto\//,
  /^agent\/scripts\/codegen\.sh$/,
  /^packages\/agent-proto\/scripts\/codegen\.sh$/,
  /^packages\/agent-proto\/src\/gen\//,
];
/**
 * Workspaces whose change can alter the public API surface: the API routes,
 * the contracts schemas behind them, and the SDK/React packages. Everything the
 * API depends on reaches this set through `transitiveDependents`.
 */
const PUBLIC_API_WORKSPACES = new Set([
  "@opengeni/api-router",
  "@opengeni/contracts",
  "@opengeni/react",
  "@opengeni/sdk",
]);
const MIGRATION_FENCES = [/^packages\/db\/drizzle\//, /^packages\/db\/src\/migrate\.ts$/];
/**
 * Paths whose change runs the blocking fault-injection lane (test/fault-injection).
 * Orchestrator code elsewhere is selected by its content
 * (`orchestratorFaultInjectionContent`): a source file importing
 * `@opengeni/orchestrator` or naming an orchestrator table, or a migration
 * touching one.
 */
const ORCHESTRATOR_FAULT_INJECTION_PATHS = [
  /^packages\/orchestrator\//,
  /^apps\/[^/]+\/src\/orchestrator\//,
  /^packages\/db\/drizzle\/\d+_[^/]*orchestrat[^/]*\.sql$/,
  /^test\/fault-injection\//,
  // The background workflows' step list and the activity options both engines share.
  /^packages\/core\/src\/(?:orchestrator-workflows|workflow-activity-options)\.ts$/,
];
/** Orchestrator tables: `orchestrator_*`, the pg-boss schema and the schedule tick's tables. */
const ORCHESTRATOR_TABLE_PATTERN =
  /\b(?:orchestrator_[a-z]|opengeni_jobs|scheduled_task_(?:fire|orchestration))/;
// scripts/ci names the tables in its own rules (this file), so it is not selected by content.
const ORCHESTRATOR_CONTENT_SOURCE = /^(?:apps\/|packages\/|scripts\/(?!ci\/)).+\.tsx?$/;
/** An import (type-only included) of `@opengeni/orchestrator` or of an `orchestrator/` directory. */
const ORCHESTRATOR_IMPORT_PATTERN =
  /\b(?:from|import)\s*\(?\s*["'](?:@opengeni\/orchestrator|\.{1,2}\/(?:[^"'\n]*\/)?orchestrator)(?:\/[^"'\n]*)?["']/;
const TEST_SOURCE = /(?:^|\/)test\/|\.(?:test|integration)\.tsx?$/;
const DOC_PATTERN = /^(?:docs\/.+\.mdx?|[^/]+\.md|\.changeset\/[^/]+\.md)$/;

export const TEMPORAL_WORKFLOW_INTEGRATION_TESTS = [
  "test/integration/temporal-workflow.integration.ts",
  "test/integration/session-idle-close.integration.ts",
] as const;

const TEMPORAL_WORKFLOW_DEPENDENCIES = [
  "@opengeni/worker-bundle",
  "@opengeni/db",
  "@opengeni/events",
];

const ROOT_TEST_DEPENDENCIES: Record<string, string[]> = {
  "test/integration/sdk-compatibility.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/sdk",
    "@opengeni/react",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/events",
    "@opengeni/runtime",
    "@opengeni/worker-bundle",
    "@opengeni/storage",
    "@opengeni/testing",
  ],
  "test/integration/background-command-wake.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/core",
    "@opengeni/runtime",
    "@opengeni/db",
    "@opengeni/events",
    "@opengeni/storage",
    "@opengeni/testing",
  ],
  "test/integration/child-wait-boundary.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/runtime",
    "@opengeni/db",
    "@opengeni/events",
    "@opengeni/testing",
  ],
  "test/integration/api.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/events",
    "@opengeni/react",
    "@opengeni/runtime",
    "@opengeni/storage",
  ],
  "test/integration/file-upload.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/storage",
  ],
  "test/integration/db.integration.ts": ["@opengeni/db"],
  "test/integration/subscription-core-codex-wait.integration.ts": [
    "@opengeni/worker-bundle",
    "@opengeni/db",
    "@opengeni/events",
    "@opengeni/testing",
  ],
  "test/integration/durable-queue-control.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/events",
    "@opengeni/runtime",
    "@opengeni/testing",
  ],
  "test/integration/nats.integration.ts": ["@opengeni/events"],
  "test/integration/object-storage.integration.ts": ["@opengeni/storage", "@opengeni/testing"],
  "test/integration/selfhosted-auth-callout.integration.ts": [
    "@opengeni/agent-proto",
    "@opengeni/api-router",
    "@opengeni/events",
  ],
  "test/integration/selfhosted-control-transport.integration.ts": [
    "@opengeni/agent-proto",
    "@opengeni/events",
    "@opengeni/runtime",
    "@opengeni/testing",
  ],
  "test/integration/worker-activity.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/events",
    "@opengeni/runtime",
  ],
  "test/integration/worker-restart.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/db",
    "@opengeni/events",
  ],
  "test/integration/postgres-orchestrator.integration.ts": [
    "@opengeni/worker-bundle",
    "@opengeni/db",
    "@opengeni/orchestrator",
    "@opengeni/testing",
  ],
  "test/integration/postgres-orchestrator-cutover.integration.ts": [
    "@opengeni/worker-bundle",
    "@opengeni/db",
    "@opengeni/orchestrator",
    "@opengeni/testing",
  ],
  "test/integration/postgres-orchestrator-stuck-work.integration.ts": [
    "@opengeni/worker-bundle",
    "@opengeni/config",
    "@opengeni/db",
    "@opengeni/orchestrator",
    "@opengeni/testing",
  ],
  "test/integration/postgres-orchestrator-temporal.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/core",
    "@opengeni/config",
    "@opengeni/db",
    "@opengeni/orchestrator",
    "@opengeni/testing",
  ],
  "test/integration/session-usage-limit-restart.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/runtime",
    "@opengeni/db",
    "@opengeni/testing",
  ],
  "test/integration/workspace-capture.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/db",
    "@opengeni/storage",
  ],
  "test/integration/workspace-isolation.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/core",
    "@opengeni/db",
  ],
  "test/integration/slack-bot-direct-message.integration.ts": [
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/contracts",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/events",
    "@opengeni/runtime",
    "@opengeni/testing",
  ],
  "test/e2e/browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/api-router",
    "@opengeni/worker-bundle",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/testing",
  ],
  "test/e2e/transcription.browser.e2e.ts": [
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/voice-recording-storage.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/fleet-policy.browser.e2e.ts": ["@opengeni/react", "@opengeni/sdk", "@opengeni/testing"],
  "test/e2e/react-demo-mobile.browser.e2e.ts": [
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/session-header.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/api-router",
    "@opengeni/db",
    "@opengeni/events",
    "@opengeni/testing",
  ],
  "test/e2e/browser-viewer-fit.browser.e2e.ts": [
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/artifact-library.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/artifact-desktop.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/embedded-artifact-viewer.browser.e2e.ts": [
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/embedded-interaction-viewer.browser.e2e.ts": [
    "@opengeni/api-router",
    "@opengeni/browserd",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/chat-media-entry.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/artifact-spreadsheet-canvas.browser.e2e.ts": [
    "@opengeni/artifact-tool",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/artifact-spreadsheet-scroll.browser.e2e.ts": [
    "@opengeni/artifact-tool",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/ai-gateway-connection.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/claude-subscription.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/codex-account.browser.e2e.ts": ["opengeni-web", "@opengeni/sdk", "@opengeni/testing"],
  "test/e2e/code-editor.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/composer-responsive.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/modal-layer.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/workspace-pause-timers.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/db",
    "@opengeni/sdk",
    "@opengeni/worker-bundle",
    "@opengeni/testing",
  ],
  "test/e2e/connected-machine-removal.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/db",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/crypto-random-uuid.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/developer-settings.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/organization-workspace-administration.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/testing",
  ],
  "test/e2e/ios-purchase-presentation.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/credits-insights.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/usage-allowances.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/custom-api-control-center.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/editable-artifacts.browser.e2e.ts": [
    "@opengeni/api-router",
    "@opengeni/artifact-kernel-wasm-document",
    "@opengeni/artifact-kernel-wasm-presentation",
    "@opengeni/artifact-kernel-wasm-spreadsheet",
    "@opengeni/artifact-tool",
    "@opengeni/react",
    "@opengeni/runtime",
    "@opengeni/sdk",
    "@opengeni/testing",
    "@opengeni/worker-bundle",
  ],
  "test/e2e/artifact-static-renderer.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/codex-overview.e2e.ts": [
    "opengeni-web",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/db",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/composer-pane.browser.e2e.ts": ["opengeni-web", "@opengeni/react", "@opengeni/testing"],
  "test/e2e/composer-focus-handoff.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/composer-keyboard.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/composer-menus.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/teams-approval.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/connector-accounts.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/compact-session-view.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/queue-surface.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/annotation-scroll.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/approval-press.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/text-surfaces.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/meeting-sticky-bars.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/approval-room.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/user-message-disclosure.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/realtime-demo.browser.e2e.ts": [
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/react-compiled-css.browser.e2e.ts": ["@opengeni/react"],
  "test/e2e/site-ui-visual-quality.browser.e2e.ts": ["@opengeni/sdk"],
  "test/e2e/session-relay-headers.browser.e2e.ts": ["@opengeni/sdk", "@opengeni/contracts"],
  "test/e2e/secrets-fake-login-suite.browser.e2e.ts": ["@opengeni/testing"],
  "test/e2e/external-vaults.e2e.ts": [
    "@opengeni/api-router",
    "@opengeni/config",
    "@opengeni/contracts",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/sdk",
    "@opengeni/vaults",
  ],
  "test/e2e/secrets-fake-login.browser.e2e.ts": [
    "@opengeni/api-router",
    "@opengeni/browserd",
    "@opengeni/contracts",
    "@opengeni/testing",
    "@opengeni/vaults",
  ],
  "test/e2e/preview-loading.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/restored-attachment-preview.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/session-pins.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/db",
    "@opengeni/testing",
  ],
  "test/e2e/archived-chat-status.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/testing",
  ],
  "test/e2e/slack-settings.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/browser-extension",
    "@opengeni/testing",
  ],
  "test/e2e/slack-access-link.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/slack-installation-binding.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/contracts",
    "@opengeni/testing",
  ],
  "test/e2e/source-packages-control-center.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/timeline-scroll.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/timeline-exchange-fold.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/timeline-tip-follow.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/first-send-reveal.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/lossless-message.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/machine-card.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/knowledge-surfaces.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/db",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/organization-onboarding-acceptance.e2e.ts": [
    "opengeni-web",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/organization-recovery.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/personal-github-identity.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/browser-accounts-acceptance.e2e.ts": [
    "opengeni-web",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/browser-account-request-observation.browser.e2e.ts": [],
  "test/e2e/managed-actor-response.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/member-connection-access.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/onepassword-catalog.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/browser-account-read-diagnostics.test.ts": [],
  "test/e2e/personal-workspace-accessibility.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/appearance.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/form-page-footer.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/signed-out-page.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/capability-catalog.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/capabilities.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/browser-extension",
    "@opengeni/testing",
  ],
  "test/e2e/plugin-discovery.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/plugin-removal.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/capability-details.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/workspace-switcher-trigger.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/session-rail-row-metadata.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/project-profile.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/project-rename.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/session-sidebar.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/desktop-rail.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/sidebar-context-menu.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/desktop-corner.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/agents.browser.e2e.ts": ["opengeni-web", "@opengeni/react", "@opengeni/testing"],
  "test/e2e/admin-step-up-page-load.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/api-router",
    "@opengeni/contracts",
    "@opengeni/core",
    "@opengeni/db",
    "@opengeni/testing",
  ],
  "test/e2e/error-branding.browser.e2e.ts": [
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/skill-review.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/session-skill-review.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/session-usage-limit.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/site-conversations.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/site-navigation.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/setup-account-token.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/personal-resource-attachments.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/workbench.browser.e2e.ts": ["@opengeni/react", "@opengeni/testing"],
  "test/e2e/session-artifact-navigation.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/testing",
  ],
  "test/e2e/session-capability-cards.browser.e2e.ts": ["opengeni-web", "@opengeni/testing"],
  "test/e2e/session-search.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/api-router",
    "@opengeni/db",
    "@opengeni/testing",
  ],
  "test/e2e/new-conversation.browser.e2e.ts": [
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/session-conversation-controller.browser.e2e.ts": [
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/session-lazy-panels.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/session-loading-startup.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/failed-session-recovery.browser.e2e.ts": [
    "opengeni-web",
    "@opengeni/react",
    "@opengeni/sdk",
    "@opengeni/testing",
  ],
  "test/e2e/opstream-runner.e2e.ts": ["@opengeni/runtime", "@opengeni/api-router"],
  "test/e2e/channel-a.e2e.ts": ["@opengeni/runtime", "@opengeni/api-router"],
  "test/e2e/rig-setup.e2e.ts": ["@opengeni/runtime", "@opengeni/api-router"],
  "test/e2e/rig-verification.e2e.ts": ["@opengeni/runtime", "@opengeni/api-router"],
  "test/e2e/sandbox.e2e.ts": [
    "@opengeni/runtime",
    "@opengeni/worker-bundle",
    "@opengeni/api-router",
  ],
};

const BROWSER_ACCEPTANCE_TESTS: Readonly<Record<BrowserAcceptanceLane, readonly string[]>> = {
  accounts: [
    "test/e2e/browser-accounts-acceptance.e2e.ts",
    "test/e2e/browser-account-request-observation.browser.e2e.ts",
  ],
  interaction: [
    "test/e2e/codex-overview.e2e.ts",
    "test/e2e/custom-api-control-center.browser.e2e.ts",
    "test/e2e/queue-surface.browser.e2e.ts",
    "test/e2e/timeline-scroll.browser.e2e.ts",
    "test/e2e/timeline-exchange-fold.browser.e2e.ts",
    "test/e2e/timeline-tip-follow.browser.e2e.ts",
    "test/e2e/lossless-message.browser.e2e.ts",
    "test/e2e/machine-card.browser.e2e.ts",
    "test/e2e/user-message-disclosure.browser.e2e.ts",
    "test/e2e/session-search.browser.e2e.ts",
    "test/e2e/realtime-demo.browser.e2e.ts",
    "test/e2e/source-packages-control-center.browser.e2e.ts",
  ],
  knowledge: ["test/e2e/session-pins.browser.e2e.ts", "test/e2e/knowledge-surfaces.browser.e2e.ts"],
  onboarding: ["test/e2e/organization-onboarding-acceptance.e2e.ts"],
  workbench: [
    "test/e2e/artifact-spreadsheet-canvas.browser.e2e.ts",
    "test/e2e/artifact-spreadsheet-scroll.browser.e2e.ts",
    "test/e2e/artifact-static-renderer.browser.e2e.ts",
    "test/e2e/editable-artifacts.browser.e2e.ts",
    "test/e2e/workbench.browser.e2e.ts",
  ],
};

/** The curated browser acceptance lanes and the tests each runs. */
export { BROWSER_ACCEPTANCE_TESTS };

for (const path of TEMPORAL_WORKFLOW_INTEGRATION_TESTS) {
  ROOT_TEST_DEPENDENCIES[path] = [...TEMPORAL_WORKFLOW_DEPENDENCIES];
}

const ROOT_TEST_HELPER_DEPENDENTS: Record<string, readonly string[]> = {
  "test/integration/sdk-compatibility/consumer.ts": [
    "test/integration/sdk-compatibility.integration.ts",
  ],
  "test/integration/sdk-compatibility/versions.json": [
    "test/integration/sdk-compatibility.integration.ts",
  ],
  "test/e2e/browser-account-read-diagnostics.ts": [
    "test/e2e/browser-accounts-acceptance.e2e.ts",
    "test/e2e/browser-account-read-diagnostics.test.ts",
  ],
  "test/e2e/browser-account-axe-diagnostics.ts": [
    "test/e2e/browser-accounts-acceptance.e2e.ts",
    "test/e2e/browser-account-request-observation.browser.e2e.ts",
  ],
  "test/e2e/browser-account-request-observation.ts": [
    "test/e2e/browser-accounts-acceptance.e2e.ts",
    "test/e2e/browser-account-request-observation.browser.e2e.ts",
  ],
  "test/e2e/desktop-window-bar.ts": [
    "test/e2e/artifact-desktop.browser.e2e.ts",
    "test/e2e/desktop-corner.browser.e2e.ts",
    "test/e2e/desktop-rail.browser.e2e.ts",
    "test/e2e/session-sidebar.browser.e2e.ts",
    "test/e2e/signed-out-page.browser.e2e.ts",
  ],
};

const ARTIFACT_RUNTIME_WORKSPACES = [
  "@opengeni/api-router",
  "@opengeni/artifact-kernel-wasm-document",
  "@opengeni/artifact-kernel-wasm-presentation",
  "@opengeni/artifact-kernel-wasm-spreadsheet",
  "@opengeni/artifact-tool",
  "@opengeni/react",
  "@opengeni/runtime",
  "@opengeni/sdk",
  "@opengeni/worker-bundle",
] as const;
const ARTIFACT_RUNTIME_SOURCE_WORKSPACES = new Set([
  "@opengeni/artifact-kernel-wasm-document",
  "@opengeni/artifact-kernel-wasm-presentation",
  "@opengeni/artifact-kernel-wasm-spreadsheet",
  "@opengeni/artifact-tool",
]);
const ARTIFACT_RUNTIME_SCRIPT_PATTERN = /^scripts\/[^/]*artifact[^/]*\.ts$/;
const ARTIFACT_RUNTIME_SCRIPT_TEST_PATTERN = /^scripts\/[^/]*artifact[^/]*\.test\.ts$/;
const ARTIFACT_SKILL_PATTERN = /^packages\/runtime\/src\/bundled_(?:artifact|site|video)_skills\//;

type RootPathImpact = Readonly<{
  packages: readonly string[];
  unitTests: readonly string[];
  reason: string;
}>;

function rootPathImpact(path: string, unitTests: readonly string[]): RootPathImpact | null {
  if (ARTIFACT_RUNTIME_SCRIPT_PATTERN.test(path)) {
    return {
      packages: ARTIFACT_RUNTIME_WORKSPACES,
      unitTests: unitTests.filter((candidate) =>
        ARTIFACT_RUNTIME_SCRIPT_TEST_PATTERN.test(candidate),
      ),
      reason: "artifact runtime build/verification boundary",
    };
  }
  if (ARTIFACT_SKILL_PATTERN.test(path)) {
    return {
      packages: ["@opengeni/runtime"],
      unitTests: ["scripts/bundled-artifact-skills.test.ts"],
      reason: "bundled artifact skill source boundary",
    };
  }
  return null;
}

function focusedArtifactRuntimeRequired(
  graph: WorkspaceGraph,
  changedFiles: readonly string[],
): boolean {
  return changedFiles.some((path) => {
    if (ARTIFACT_RUNTIME_SCRIPT_PATTERN.test(path)) return true;
    const pkg = workspaceForPath(graph, path);
    return pkg ? ARTIFACT_RUNTIME_SOURCE_WORKSPACES.has(pkg.name) : false;
  });
}

function importedWorkspaceDependencies(graph: WorkspaceGraph, path: string): Set<string> {
  const source = readFileSync(path, "utf8");
  const imports = new Bun.Transpiler({
    loader: path.endsWith(".tsx") ? "tsx" : "ts",
  })
    .scanImports(source)
    .map(({ path: specifier }) => specifier);
  const workspaceNames = new Set(graph.packages.map((pkg) => pkg.name));
  const dependencies = new Set<string>();
  for (const specifier of imports) {
    const name = publishedPackageOfSpecifier(specifier);
    if (name) {
      if (!workspaceNames.has(name)) {
        throw new Error(`${path} imports unknown workspace dependency ${name}`);
      }
      dependencies.add(name);
      continue;
    }
    if (!specifier.startsWith(".")) continue;
    const resolved = normalizeRepositoryPath(
      relative(process.cwd(), resolve(dirname(path), specifier)),
    );
    const pkg = workspaceForPath(graph, resolved);
    if (pkg) dependencies.add(pkg.name);
  }
  return dependencies;
}

function rootTestDependencies(graph: WorkspaceGraph, path: string): string[] | null {
  const declared = ROOT_TEST_DEPENDENCIES[path];
  if (!declared) return null;
  return [...new Set([...declared, ...importedWorkspaceDependencies(graph, path)])].sort();
}

/**
 * The workspaces a test depends on directly: its own workspace, or for a root
 * test its declared and imported workspaces. Null for an unmapped root test.
 */
export function directTestWorkspaces(
  path: string,
  graph: WorkspaceGraph = createWorkspaceGraph(),
): string[] | null {
  const pkg = workspaceForPath(graph, path);
  if (pkg) return [pkg.name];
  return rootTestDependencies(graph, path);
}

function selectedBrowserAcceptanceLanes(
  graph: WorkspaceGraph,
  affected: ReadonlySet<string>,
  changedTests: ReadonlySet<string>,
): BrowserAcceptanceLane[] {
  return (Object.entries(BROWSER_ACCEPTANCE_TESTS) as [BrowserAcceptanceLane, readonly string[]][])
    .filter(([, paths]) =>
      paths.some((path) => {
        if (changedTests.has(path)) return true;
        const dependencies = rootTestDependencies(graph, path);
        if (!dependencies) {
          throw new Error(`browser acceptance test is missing a dependency mapping: ${path}`);
        }
        return dependencies.some((name) => affected.has(name));
      }),
    )
    .map(([lane]) => lane);
}

function normalizeRepositoryPath(path: string): string {
  return path.split(sep).join("/");
}

export function assertRootTestDependencyMapComplete(graph = createWorkspaceGraph()): void {
  for (const path of Object.keys(ROOT_TEST_DEPENDENCIES)) {
    if (!existsSync(path))
      throw new Error(`root test dependency mapping references missing file: ${path}`);
    rootTestDependencies(graph, path);
  }
}

function matchesAny(path: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(path));
}

function faultInjectionRequired(changedFiles: readonly string[]): boolean {
  return (
    changedFiles.length === 0 ||
    changedFiles.some(
      (path) =>
        matchesAny(path, ORCHESTRATOR_FAULT_INJECTION_PATHS) ||
        orchestratorFaultInjectionContent(path),
    )
  );
}

/**
 * A changed migration that touches an orchestrator table, or non-test source
 * that imports orchestrator code or names an orchestrator table. A
 * deleted file is judged by its path alone.
 */
export function orchestratorFaultInjectionContent(path: string): boolean {
  const migration = /^packages\/db\/drizzle\/[^/]+\.sql$/.test(path);
  const source = ORCHESTRATOR_CONTENT_SOURCE.test(path) && !TEST_SOURCE.test(path);
  if ((!migration && !source) || !existsSync(path)) return false;
  const content = readFileSync(path, "utf8");
  if (ORCHESTRATOR_TABLE_PATTERN.test(content)) return true;
  return !migration && ORCHESTRATOR_IMPORT_PATTERN.test(content);
}

function exampleBuildProjects(
  graph: WorkspaceGraph,
  selected: (pkg: WorkspaceGraph["packages"][number]) => boolean = () => true,
): string[] {
  return graph.packages
    .filter((pkg) => pkg.dir.startsWith("examples/") && selected(pkg))
    .filter((pkg) => typeof pkg.packageJson.scripts?.build === "string")
    .map((pkg) => pkg.dir)
    .sort();
}

function fullPlan(
  graph: WorkspaceGraph,
  changedFiles: string[],
  reasons: ImpactReason[],
  base: string | null,
  head: string | null,
): ImpactPlan {
  const tests = discoverTestFiles();
  const ignoredBuildPackages = changesetIgnoreSet();
  const examples = exampleBuildProjects(graph);
  return {
    schemaVersion: 1,
    mode: "full",
    base,
    head,
    changedFiles,
    affectedPackages: graph.packages.map((pkg) => pkg.name).sort(),
    typecheckProjects: typecheckProjects(graph),
    unitTests: tests.unit,
    integrationTests: tests.integration,
    e2eTests: tests.e2e,
    browserAcceptanceLanes: ["accounts", "interaction", "knowledge", "onboarding", "workbench"],
    artifactRuntimeRequired: true,
    faultInjectionRequired: faultInjectionRequired(changedFiles),
    buildPackages: graph.packages
      .filter((pkg) => isPublishedPackageName(pkg.name) && pkg.packageJson.private !== true)
      .filter((pkg) => !ignoredBuildPackages.has(pkg.name))
      .map((pkg) => pkg.name)
      .sort(),
    exampleBuildProjects: examples,
    guards: [
      "lint",
      "format",
      "workspace-billing",
      "path-rules",
      "docs-refs",
      "doc-snippets",
      "generated-fonts",
      "public-hygiene",
      // A migration ordinal that protected main has meanwhile assigned to
      // another file is a real conflict; catch it while the fix is one command.
      "migration-ordinals",
      // A migration-time backfill over a FORCE-RLS table silently matches zero
      // rows for the non-superuser owner Opengeni migrates as.
      "migration-rls-backfills",
      // A migration that waits for an advisory fence after a table lock
      // deadlocks with application transactions during the rollout.
      "migration-lock-order",
      // Rolling (expand/contract) is the default: a new maintenance migration
      // drains the whole fleet for its release and must justify itself.
      "migration-deployment-mode",
      "migration-online-safety",
      // Shipped migrations are applied once by name: a head may only add them.
      "migration-immutability",
      // A rolling migration runs while the previous release serves: it must not
      // revoke, drop or rename what that release's runtime posture requires.
      "migration-previous-release",
      // A ledger-replaying test without an explicit budget is one shard repack
      // away from being killed at the shard default.
      "migration-test-budgets",
      // Contract requirement IDs and the tests that claim them stay consistent.
      "subscription-contract",
      // The public API surface snapshot (docs/design/api-compatibility-policy.md).
      "public-api",
      "publish-closure",
      // `bun run dev` must load and reach its prerequisite check from a fresh
      // clone with no node_modules (scripts/check-development-bootstrap.ts).
      "development-bootstrap",
      ...(examples.length > 0 ? ["example-builds"] : []),
    ],
    reasons,
  };
}

export function createImpactPlan(
  changedInput: readonly string[],
  options: {
    forceFull?: boolean;
    base?: string | null;
    head?: string | null;
  } = {},
): ImpactPlan {
  assertTestTierMapComplete();
  const graph = createWorkspaceGraph();
  assertRootTestDependencyMapComplete(graph);
  const base = options.base ?? null;
  const head = options.head ?? null;
  const changedFiles = [...new Set(changedInput.map((path) => path.trim()).filter(Boolean))].sort();
  const reasons: ImpactReason[] = [];
  if (options.forceFull) {
    reasons.push({
      path: "*",
      reason: "full mode requested (main/scheduled safety net)",
    });
    return fullPlan(graph, changedFiles, reasons, base, head);
  }
  if (changedFiles.length === 0) {
    reasons.push({
      path: "*",
      reason: "no trustworthy changed-file set; failing closed",
    });
    return fullPlan(graph, changedFiles, reasons, base, head);
  }

  for (const path of changedFiles) {
    if (path.startsWith("/") || path.includes("\\") || path.split("/").includes("..")) {
      reasons.push({
        path,
        reason: "invalid or non-repository path; failing closed",
      });
      return fullPlan(graph, changedFiles, reasons, base, head);
    }
    if (matchesAny(path, GLOBAL_FENCES)) {
      reasons.push({ path, reason: "global toolchain/build/CI fence" });
      return fullPlan(graph, changedFiles, reasons, base, head);
    }
    if (matchesAny(path, GENERATED_FENCES)) {
      reasons.push({ path, reason: "generated source/codegen fence" });
      return fullPlan(graph, changedFiles, reasons, base, head);
    }
    if (matchesAny(path, MIGRATION_FENCES)) {
      reasons.push({ path, reason: "migration/schema ordering fence" });
      return fullPlan(graph, changedFiles, reasons, base, head);
    }
  }

  if (changedFiles.every((path) => DOC_PATTERN.test(path))) {
    return {
      schemaVersion: 1,
      mode: "docs",
      base,
      head,
      changedFiles,
      affectedPackages: [],
      typecheckProjects: [],
      unitTests: [],
      integrationTests: [],
      e2eTests: [],
      browserAcceptanceLanes: [],
      artifactRuntimeRequired: false,
      faultInjectionRequired: false,
      buildPackages: [],
      exampleBuildProjects: [],
      // The subscription contract is a document, so a docs-only change to it
      // must still be checked against the tests that claim its requirements.
      guards: [
        "format",
        "docs-refs",
        // Docs samples are typechecked against the SDK they describe.
        "doc-snippets",
        "generated-fonts",
        "public-hygiene",
        "subscription-contract",
      ],
      reasons: changedFiles.map((path) => ({
        path,
        reason: "documentation-only change",
      })),
    };
  }

  const tests = discoverTestFiles();
  const direct = new Set<string>();
  const changedTests = new Set<string>();
  for (const path of changedFiles) {
    // Docs and changeset notes select no tests; the docs, format and
    // release-plan guards check them on every run.
    if (DOC_PATTERN.test(path)) {
      reasons.push({ path, reason: "documentation or changeset note" });
      continue;
    }
    const pkg = workspaceForPath(graph, path);
    if (pkg && !ARTIFACT_SKILL_PATTERN.test(path)) {
      direct.add(pkg.name);
      reasons.push({ path, reason: `workspace ${pkg.name}` });
      if (/\.test\.tsx?$/.test(path) && existsSync(join(process.cwd(), path)))
        changedTests.add(path);
      continue;
    }
    if (path === "test/source-hygiene.test.ts") {
      changedTests.add(path);
      reasons.push({ path, reason: "root source-hygiene test" });
      continue;
    }
    const rootImpact = rootPathImpact(path, tests.unit);
    if (rootImpact) {
      const stalePackage = rootImpact.packages.find((name) => !graph.byName.has(name));
      const staleTest = rootImpact.unitTests.find((testPath) => !existsSync(testPath));
      if (stalePackage || staleTest) {
        reasons.push({
          path,
          reason: `${rootImpact.reason} mapping is stale; failing closed`,
        });
        return fullPlan(graph, changedFiles, reasons, base, head);
      }
      for (const name of rootImpact.packages) direct.add(name);
      for (const testPath of rootImpact.unitTests) changedTests.add(testPath);
      reasons.push({ path, reason: rootImpact.reason });
      continue;
    }
    const helperDependents = ROOT_TEST_HELPER_DEPENDENTS[path];
    if (helperDependents) {
      for (const dependent of helperDependents) {
        const dependencies = rootTestDependencies(graph, dependent);
        if (!dependencies) {
          reasons.push({
            path,
            reason: `root test helper mapping is stale for ${dependent}; failing closed`,
          });
          return fullPlan(graph, changedFiles, reasons, base, head);
        }
        changedTests.add(dependent);
        for (const name of dependencies) direct.add(name);
      }
      reasons.push({
        path,
        reason: `explicit root integration helper dependency rule (${helperDependents.length} tests)`,
      });
      continue;
    }
    const dependencies = rootTestDependencies(graph, path);
    if (dependencies) {
      changedTests.add(path);
      for (const name of dependencies) direct.add(name);
      reasons.push({
        path,
        reason: "explicit root integration/e2e dependency rule",
      });
      continue;
    }
    reasons.push({ path, reason: "unmapped repository path; failing closed" });
    return fullPlan(graph, changedFiles, reasons, base, head);
  }

  const affected = transitiveDependents(graph, direct);
  const unitTestSet = new Set(tests.unit);
  const unit = new Set([...changedTests].filter((path) => unitTestSet.has(path)));
  for (const path of tests.unit) {
    const pkg = workspaceForPath(graph, path);
    if (pkg && affected.has(pkg.name)) unit.add(path);
  }
  if (changedFiles.some((path) => !/\.test\.tsx?$/.test(path))) {
    unit.add("test/source-hygiene.test.ts");
  }

  function rootTests(paths: readonly string[]): string[] {
    return paths.filter((path) => {
      if (changedTests.has(path)) return true;
      const pkg = workspaceForPath(graph, path);
      if (pkg) return affected.has(pkg.name);
      const dependencies = rootTestDependencies(graph, path);
      if (!dependencies) return true; // Missing rule is conservative, never a skip.
      return dependencies.some((name) => affected.has(name));
    });
  }

  const projects = graph.packages
    .filter((pkg) => affected.has(pkg.name) && existsSync(join(pkg.dir, "tsconfig.json")))
    .map((pkg) => pkg.dir);
  const buildPackages = graph.packages
    .filter((pkg) => !changesetIgnoreSet().has(pkg.name))
    .filter(
      (pkg) =>
        affected.has(pkg.name) &&
        isPublishedPackageName(pkg.name) &&
        pkg.packageJson.private !== true,
    )
    .map((pkg) => pkg.name)
    .sort();
  if (buildPackages.some((name) => name === "@opengeni/sdk" || name === "@opengeni/react")) {
    for (const linked of ["@opengeni/sdk", "@opengeni/react"]) {
      if (!buildPackages.includes(linked)) buildPackages.push(linked);
    }
    buildPackages.sort();
  }
  const examples = exampleBuildProjects(graph, (pkg) => affected.has(pkg.name));
  const guards = [
    "lint",
    "format",
    "workspace-billing",
    // Any split or moved file can leave a rule naming its old path.
    "path-rules",
    "docs-refs",
    // Any SDK or React change can break a docs sample; the check takes seconds.
    "doc-snippets",
    "generated-fonts",
    "public-hygiene",
    // Not gated on `packages/db/drizzle/`: the case this exists for is a NEW
    // ledger-replaying test, which adds a `*.test.ts` and touches no migration.
    // It parses every test file in about two seconds, so it runs unconditionally.
    "migration-test-budgets",
    // Any test file can name a contract requirement ID; the check reads every
    // test file in about a second, so it runs unconditionally too.
    "subscription-contract",
  ];
  if (changedFiles.some((path) => path.startsWith("packages/db/drizzle/"))) {
    guards.push(
      "migration-ordinals",
      "migration-rls-backfills",
      "migration-lock-order",
      "migration-deployment-mode",
      "migration-online-safety",
      "migration-immutability",
      "migration-previous-release",
    );
  }
  if (
    [...affected].some((name) => PUBLIC_API_WORKSPACES.has(name)) ||
    changedFiles.includes("test/integration/sdk-compatibility/versions.json")
  ) {
    guards.push("public-api");
  }
  if (buildPackages.length > 0) guards.push("publish-closure");
  if (examples.length > 0) guards.push("example-builds");
  // Only scripts/ and the root manifest can change what `bun run dev` loads
  // before it installs dependencies.
  if (changedFiles.some((path) => path.startsWith("scripts/") || path === "package.json")) {
    guards.push("development-bootstrap");
  }

  return {
    schemaVersion: 1,
    mode: "focused",
    base,
    head,
    changedFiles,
    affectedPackages: [...affected].sort(),
    typecheckProjects: projects,
    unitTests: [...unit].filter((path) => existsSync(join(process.cwd(), path))).sort(),
    integrationTests: rootTests(tests.integration),
    e2eTests: rootTests(tests.e2e),
    browserAcceptanceLanes: selectedBrowserAcceptanceLanes(graph, affected, changedTests),
    artifactRuntimeRequired: focusedArtifactRuntimeRequired(graph, changedFiles),
    faultInjectionRequired: faultInjectionRequired(changedFiles),
    buildPackages,
    exampleBuildProjects: examples,
    guards,
    reasons,
  };
}

export function parseGitNameStatus(output: string): string[] {
  const fields = output.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const changed = new Set<string>();
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status || !/^[ACDMRTUXB][0-9]*$/.test(status)) {
      throw new Error(`unrecognized git name-status record: ${status ?? "<missing>"}`);
    }
    const oldPath = fields[index++];
    if (!oldPath) throw new Error(`missing path for git status ${status}`);
    changed.add(oldPath);
    if (status.startsWith("R") || status.startsWith("C")) {
      const newPath = fields[index++];
      if (!newPath) throw new Error(`missing destination for git status ${status}`);
      changed.add(newPath);
    }
  }
  return [...changed].sort();
}

export function gitChangedFiles(base: string, head: string): string[] {
  // Rename and copy detection reads the changed files' contents.
  ensureDiffBlobs(process.cwd(), base, head);
  const output = execFileSync(
    "git",
    [
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      "--find-copies",
      "--diff-filter=ACDMRTUXB",
      `${base}...${head}`,
    ],
    { encoding: "utf8" },
  );
  return parseGitNameStatus(output);
}

function usage(): never {
  throw new Error(
    "usage: bun scripts/ci/impact.ts [--base <sha> --head <sha> | --files <path>] [--full] [--output <json>]",
  );
}

export function main(args = process.argv.slice(2)): void {
  let base: string | null = null;
  let head: string | null = null;
  let filesPath: string | null = null;
  let outputPath: string | null = null;
  let forceFull = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--base") base = args[++index] ?? usage();
    else if (arg === "--head") head = args[++index] ?? usage();
    else if (arg === "--files") filesPath = args[++index] ?? usage();
    else if (arg === "--output") outputPath = args[++index] ?? usage();
    else if (arg === "--full") forceFull = true;
    else usage();
  }
  let changed: string[] = [];
  if (filesPath) changed = readFileSync(filesPath, "utf8").split("\n").filter(Boolean);
  else if (base && head) changed = gitChangedFiles(base, head);
  else if (!forceFull) usage();
  const plan = createImpactPlan(changed, { forceFull, base, head });
  const json = `${JSON.stringify(plan, null, 2)}\n`;
  if (outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, json);
    process.stdout.write(`${impactPlanConsoleSummary(plan, outputPath)}\n`);
    return;
  }
  process.stdout.write(json);
}

if (import.meta.main) main();
