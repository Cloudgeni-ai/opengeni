import {
  declarationModuleSpecifiers,
  runtimeModuleSpecifiers,
  type RuntimeLoader,
} from "./publish-closure-imports";

const sourceRoots = [
  "apps",
  "packages",
  "scripts",
  "deploy",
  ".github",
  ".agents",
  "README.md",
  "AGENTS.md",
  "docs/rules",
  ".env.example",
];

export type Finding = {
  file: string;
  message: string;
};

export async function auditWorkspaceBillingStatic(
  roots: string[] = sourceRoots,
): Promise<Finding[]> {
  const files = await listFiles(roots);
  const findings: Finding[] = [];

  for (const file of files) {
    if (file === "scripts/check-workspace-billing-static.ts") {
      continue;
    }
    const text = await Bun.file(file)
      .text()
      .catch(() => "");
    if (!text) {
      continue;
    }
    checkUnscopedOperationalRoutes(file, text, findings);
    await checkForbiddenProviderImports(file, text, findings);
    checkBillingPortalSurface(file, text, findings);
    if (file === GITHUB_APP_MANIFEST_FILE) {
      const receiver = await Bun.file(GITHUB_WEBHOOK_RECEIVER_FILE)
        .text()
        .catch(() => "");
      checkGithubWebhookAdvertising(file, text, receiver, findings);
    }
    checkMcpDefaults(file, text, findings);
  }

  return findings;
}

async function main(): Promise<void> {
  const findings = await auditWorkspaceBillingStatic();
  if (findings.length > 0) {
    console.error("Workspace/billing static guard failed:");
    for (const finding of findings) {
      console.error(`- ${finding.file}: ${finding.message}`);
    }
    process.exit(1);
  }

  console.log("Workspace/billing static guard passed.");
}

async function listFiles(roots: string[]): Promise<string[]> {
  const ripgrep = await runFileListCommand(["rg", "--files", ...roots]);
  if (ripgrep !== null) {
    return normalizeFileList(ripgrep);
  }
  const git = await runFileListCommand(["git", "ls-files", "--", ...roots]);
  if (git !== null) {
    return normalizeFileList(git);
  }
  throw new Error("Unable to list source files: neither rg nor git ls-files is available");
}

function spawnFileListCommand(command: string[]) {
  return Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function runFileListCommand(command: string[]): Promise<string | null> {
  let proc: ReturnType<typeof spawnFileListCommand>;
  try {
    proc = spawnFileListCommand(command);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed: ${stderr.trim()}`);
  }
  return stdout;
}

function normalizeFileList(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line && !line.includes("/node_modules/") && !line.startsWith("packages/react/demo-dist/"),
    );
}

// The organization MCP server is a distinct, explicitly admitted endpoint, not
// the deleted unscoped workspace tool gateway. Keep its exact leaf reference
// confined to its implementation, organization UI, SDK, generated inventory
// and end-to-end tests (including personal API keys acting through it).
// Child paths remain forbidden even in these files. See docs/mcp-surfaces.md.
const organizationMcpSurfaceFiles = new Set([
  "apps/api/src/http/oauth-paths.ts",
  // EU-only: the calling-workspace check covers the organization MCP endpoint too.
  "apps/api/src/mcp/workspace-content-flow.ts",
  "apps/api/src/organization-mcp.ts",
  "apps/api/src/organization-mcp/caller.ts",
  // Named tools on the organization MCP endpoint, and `opengeni connect`, which points coding agents at it.
  "apps/api/src/organization-mcp-tools.ts",
  "apps/api/src/organization-mcp-tools/inputs.ts",
  "packages/cli/src/connect.ts",
  "packages/cli/test/connect.test.ts",
  // Disconnect audit: an agent connected to the organization MCP endpoint disconnects.
  "apps/api/test/disconnect-audit-postgres.test.ts",
  // Organization admins list and disconnect agents connected to the organization MCP endpoint.
  "apps/api/test/organization-admin-connected-agents.test.ts",
  // Organization admins disconnect a member's agent connected to the endpoint.
  "apps/api/test/organization-admin-integration-administration.test.ts",
  // Auto-connect: Claude or an identity provider connects members to the endpoint.
  "apps/api/test/mcp-auto-connect.test.ts",
  "apps/api/test/organization-mcp-e2e.test.ts",
  "apps/api/test/personal-api-keys.test.ts",
  "apps/api/test/workspace-content-flow-e2e.test.ts",
  "apps/api/test/workspace-content-flow-mcp.test.ts",
  "apps/web/src/app-routes/public.tsx",
  "apps/web/src/components/organization-access/auto-connect.test.tsx",
  "apps/web/src/components/organization-access/connected-agents.test.tsx",
  "apps/web/src/components/organization-access/organization-connected-agents.tsx",
  "apps/web/src/dev/ui-kit/sections/page-connected-agents.tsx",
  // The auto-connect resource and audience name the organization MCP endpoint.
  "packages/contracts/src/mcp-auto-connect.ts",
  "packages/sdk/src/client/organization-connectors.ts",
  "packages/sdk/src/site-browser-runtime.gen.ts",
  // Opengeni's organization MCP endpoint added as a remote MCP server.
  "packages/runtime/test/calling-workspace-prepare.test.ts",
  "scripts/public-api/surface.gen.json",
]);

function withoutOrganizationMcpEndpoint(file: string, text: string): string {
  if (!organizationMcpSurfaceFiles.has(file.replace(/\\/g, "/"))) {
    return text;
  }
  // Generated distributions can escape a closing quote, but a backslash
  // before a path separator still leads to a forbidden workspace child path.
  return text.replace(/\/v1\/mcp(?=["'`\s)\]]|\\["'`]|$)/g, "");
}

export function checkUnscopedOperationalRoutes(file: string, text: string, out: Finding[]): void {
  if (!isSourceLike(file)) {
    return;
  }
  const forbidden = [
    /["'`]\/v1\/sessions(?:\/|["'`])/,
    /["'`]\/v1\/files(?:\/|["'`])/,
    /["'`]\/v1\/document-bases(?:\/|["'`])/,
    /["'`]\/v1\/scheduled-tasks(?:\/|["'`])/,
    /["'`]\/v1\/mcp(?:\/|["'`])/,
    /["'`]\/v1\/github\/app(?:\/|["'`])/,
    /["'`]\/v1\/github\/repositories(?:\/|["'`])/,
  ];
  const operationalText = withoutOrganizationMcpEndpoint(file, text);
  if (forbidden.some((pattern) => pattern.test(operationalText))) {
    out.push({
      file,
      message:
        "contains a deleted unscoped operational /v1 route; use /v1/workspaces/:workspaceId/...",
    });
  }
}

export async function checkForbiddenProviderImports(
  file: string,
  text: string,
  out: Finding[],
): Promise<void> {
  const normalized = file.replace(/\\/g, "/");
  const moduleSpecifiers = await importedModuleSpecifiers(normalized, text);
  const betterAuthImport = moduleSpecifiers.some(
    (specifier) =>
      specifier === "better-auth" ||
      specifier.startsWith("better-auth/") ||
      specifier.startsWith("@better-auth/"),
  );
  // `@opengeni/core`'s ManagedAuth alias is a documented, deliberate exception: a
  // TYPE-ONLY `import type { Auth } from "better-auth"` that tsup fully erases at
  // build time, so it adds NO runtime dependency and NO pg driver to the published
  // core tarball (better-auth stays a typecheck-only devDependency). The real Better
  // Auth CONSTRUCTION (which pulls pg) stays in apps/api/src/auth. This is the only
  // better-auth reference permitted outside the managed auth module.
  const isTypeOnlyManagedAuthAlias =
    normalized === "packages/core/src/managed-auth-type.ts" &&
    /import type \{[^}]*\} from ["']better-auth["']/.test(text);
  if (
    betterAuthImport &&
    !normalized.startsWith("apps/api/src/auth/") &&
    normalized !== "apps/api/package.json" &&
    !isTypeOnlyManagedAuthAlias
  ) {
    out.push({ file, message: "imports Better Auth outside the managed auth module" });
  }
  if (
    moduleSpecifiers.some(
      (specifier) =>
        specifier === "stripe" ||
        specifier.startsWith("stripe/") ||
        // The lazy loader hands out the same SDK, so it stays in the same files.
        /(?:^|\/)stripe-sdk(?:-loader)?(?:\.[jt]s)?$/u.test(specifier),
    )
  ) {
    // Adapter tests exercise Stripe's real parameter and signature contracts.
    if (
      ![
        "apps/api/src/routes/billing.ts",
        "apps/api/src/routes/billing-stripe.ts",
        "apps/api/src/stripe-sdk.ts",
        "apps/api/src/stripe-sdk-loader.ts",
        "apps/api/src/billing-stripe-customer.ts",
        "apps/api/src/billing-subscriptions.ts",
        "apps/api/src/billing-auto-top-up.ts",
        "apps/api/src/billing-receipts.ts",
        "apps/api/src/routes/billing-auto-top-up.ts",
        "apps/api/src/routes/billing-card-attempts.ts",
        "apps/api/src/routes/billing-card-verification.ts",
        "apps/api/test/billing-auto-top-up.test.ts",
        "apps/api/test/billing-card-verification.test.ts",
        "apps/api/test/billing-auto-top-up-adjustments-postgres.test.ts",
        "apps/api/test/billing-auto-top-up-integration-postgres.test.ts",
        "apps/api/test/billing-auto-top-up.stripe-proof.ts",
        "apps/api/test/billing-receipts.test.ts",
        "apps/api/test/billing-subscriptions.test.ts",
        "apps/api/test/billing-subscriptions-review-postgres.test.ts",
        "apps/api/test/scoped-credit-checkout.test.ts",
        "apps/api/test/scoped-credits-postgres.test.ts",
        "apps/api/test/stripe-dispute-postgres.test.ts",
      ].includes(normalized)
    ) {
      out.push({ file, message: "imports Stripe outside billing route/provider code" });
    }
  }
}

async function importedModuleSpecifiers(file: string, text: string): Promise<string[]> {
  if (!text.includes("better-auth") && !text.includes("stripe")) {
    return [];
  }
  const loader = runtimeLoader(file);
  if (!loader) {
    return [];
  }
  const source = text.startsWith("#!") ? text.replace(/^#![^\n]*(?:\n|$)/, "") : text;
  const [runtime, declarations] = await Promise.all([
    runtimeModuleSpecifiers(source, loader),
    Promise.resolve(declarationModuleSpecifiers(source, file)),
  ]);
  return [...new Set([...runtime, ...declarations])];
}

function runtimeLoader(file: string): RuntimeLoader | null {
  if (file.endsWith(".tsx")) return "tsx";
  if (file.endsWith(".ts")) return "ts";
  if (file.endsWith(".jsx")) return "jsx";
  if (file.endsWith(".js")) return "js";
  return null;
}

const billingPortalSurfaceFiles = new Set([
  "apps/api/src/routes/billing.ts",
  "packages/sdk/src/client/billing.ts",
  // Generated browser distribution of the canonical SDK client.
  "packages/sdk/src/site-browser-runtime.gen.ts",
  "packages/sdk/test/client-coverage.test.ts",
  // Generated public API inventory: records the canonical route, never serves it.
  "scripts/public-api/surface.gen.json",
  // Published-SDK route inventory: records the routes a published SDK calls,
  // never serves them.
  "scripts/public-api/published-sdk.gen.json",
  // Generated organization MCP action metadata likewise records, never serves,
  // the billing route; calls dispatch through the canonical route's own guards.
  "packages/contracts/src/app-action-catalog.gen.ts",
  // Names the route a chat's action call may use, to show the page it opens;
  // records, never serves, the route.
  "packages/contracts/src/session-history.ts",
]);

export function checkBillingPortalSurface(file: string, text: string, out: Finding[]): void {
  if (
    isSourceLike(file) &&
    text.includes("/v1/billing/portal") &&
    !billingPortalSurfaceFiles.has(file)
  ) {
    out.push({
      file,
      message: "contains Stripe billing portal route outside its canonical API/SDK surface",
    });
  }
}

const GITHUB_APP_MANIFEST_FILE = "packages/github/src/app-manifest.ts";
const GITHUB_WEBHOOK_RECEIVER_FILE = "packages/core/src/domain/event-triggers/github-events.ts";
const GITHUB_WEBHOOK_PATH = ["/v1", "webhooks", "github"].join("/");
/** A template literal whose only content is one base-URL variable followed by the receiver path. */
const GITHUB_WEBHOOK_URL_TEMPLATE = new RegExp(
  `\`\\$\\{[A-Za-z_$][\\w$]*\\}${GITHUB_WEBHOOK_PATH.replaceAll("/", "\\/")}\``,
);

/**
 * The GitHub App manifest may advertise webhooks only to the event-source
 * receiver, which verifies `X-Hub-Signature-256` over the raw body and keys
 * each delivery by `X-GitHub-Delivery`, so redeliveries are idempotent.
 */
export function checkGithubWebhookAdvertising(
  file: string,
  text: string,
  receiver: string,
  out: Finding[],
): void {
  if (file !== GITHUB_APP_MANIFEST_FILE || !text.includes("hook_attributes")) return;
  const advertisesReceiver = GITHUB_WEBHOOK_URL_TEMPLATE.test(text);
  const receiverSignedAndIdempotent =
    receiver.includes('"x-hub-signature-256"') && receiver.includes('"x-github-delivery"');
  if (advertisesReceiver && receiverSignedAndIdempotent) return;
  out.push({
    file,
    message: `advertises GitHub webhooks without the signed, idempotent ${GITHUB_WEBHOOK_PATH} receiver`,
  });
}

export function checkMcpDefaults(file: string, text: string, out: Finding[]): void {
  if (!isSourceLike(file)) {
    return;
  }
  // Third-party absolute URLs (registry/catalog data) may contain "/v1/mcp" in
  // their own vendor paths; this guard targets OUR first-party default route.
  const withoutForeignUrls = text.replace(/https?:\/\/[^\s"'`\\)\]]+/g, (url) =>
    url.includes("opengeni") ? url : "",
  );
  // RFC 8414 discovery names a resource in its suffix; it does not serve MCP.
  const withoutDiscoveryRoutes = withoutForeignUrls.replace(
    /\/\.well-known\/oauth-authorization-server\/v1\/mcp(?=["'`\s)\]]|$)/g,
    "",
  );
  const defaultText = withoutOrganizationMcpEndpoint(file, withoutDiscoveryRoutes);
  if (
    // A different route such as the organization sign-in request endpoint
    // /v1/mcp-connections is not an unscoped MCP gateway default.
    /\/v1\/mcp(?![\w-])/.test(defaultText) &&
    !text.includes("/v1/workspaces/{workspaceId}/mcp") &&
    !text.includes("/v1/workspaces/${workspaceId}/mcp")
  ) {
    out.push({
      file,
      message: "contains unscoped first-party MCP default; use /v1/workspaces/{workspaceId}/mcp",
    });
  }
}

function isSourceLike(file: string): boolean {
  // Historical release notes describe removed routes; they are not live defaults
  // or current usage guidance. Keep other Markdown, source and config checked.
  if (/(^|\/)CHANGELOG\.md$/.test(file.replace(/\\/g, "/"))) {
    return false;
  }
  return /\.(ts|tsx|js|jsx|yaml|yml|json|md|example)$/.test(file);
}

if (import.meta.main) {
  await main();
}
