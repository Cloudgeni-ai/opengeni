import type { Settings } from "@opengeni/config";
import { GitHubAppApiError, githubErrorMessage } from "./errors";
import { githubHeaders } from "./http";
import { githubApiBase } from "./limits";

export function githubAppMissingSettings(settings: Settings): string[] {
  const required: Record<string, string | undefined> = {
    OPENGENI_GITHUB_APP_ID: settings.githubAppId,
    OPENGENI_GITHUB_CLIENT_ID: settings.githubClientId,
    OPENGENI_GITHUB_CLIENT_SECRET: settings.githubClientSecret,
    OPENGENI_GITHUB_APP_SLUG: settings.githubAppSlug,
    OPENGENI_GITHUB_APP_PRIVATE_KEY: settings.githubAppPrivateKey,
  };
  return Object.entries(required).flatMap(([name, value]) => (value && value.trim() ? [] : [name]));
}

export type GitHubAppSigningSettings = Pick<Settings, "githubAppId" | "githubAppPrivateKey">;

export function githubAppTokenMissingSettings(settings: GitHubAppSigningSettings): string[] {
  const required: Record<string, string | undefined> = {
    OPENGENI_GITHUB_APP_ID: settings.githubAppId,
    OPENGENI_GITHUB_APP_PRIVATE_KEY: settings.githubAppPrivateKey,
  };
  return Object.entries(required).flatMap(([name, value]) => (value && value.trim() ? [] : [name]));
}

export function buildGitHubAppManifest(input: {
  appName: string;
  baseUrl: string;
  public: boolean;
  includeCiPermissions: boolean;
  setupUrl?: string;
  /** Public address GitHub sends webhooks to when it differs from baseUrl
   * (OPENGENI_WEBHOOK_BASE_URL, for a console that isn't public). */
  webhookBaseUrl?: string | undefined;
}): Record<string, unknown> {
  const base = input.baseUrl.replace(/\/+$/, "");
  const webhookBase = (input.webhookBaseUrl?.trim() || base).replace(/\/+$/, "");
  const permissions: Record<string, string> = {
    metadata: "read",
    contents: "write",
    issues: "write",
    pull_requests: "write",
    // Required for the authenticated-user membership endpoint that proves an
    // active organization owner. Existing installations must approve this
    // permission before organization-owner self-service can succeed.
    members: "read",
  };
  const events = [
    "issues",
    "issue_comment",
    "pull_request",
    "pull_request_review",
    "pull_request_review_comment",
    "push",
    "release",
    // New repositories of an "All repositories" installation, which no
    // installation event reports: workspace allowlists follow them.
    "repository",
  ];
  if (input.includeCiPermissions) {
    permissions.actions = "read";
    permissions.checks = "read";
    permissions.statuses = "write";
    events.push("check_run", "check_suite", "workflow_run");
  }
  const manifest: Record<string, unknown> = {
    name: input.appName,
    url: base,
    redirect_url: `${base}/v1/github/app-manifest/callback`,
    callback_urls: [`${base}/v1/github/oauth/callback`],
    public: input.public,
    // A setup URL and OAuth-on-install are mutually exclusive in GitHub's App
    // contract. Opengeni needs the setup callback to receive the installation
    // id, then starts its own exact user-authorization flow.
    request_oauth_on_install: !input.setupUrl,
    default_permissions: permissions,
  };
  // GitHub must be able to reach the receiver, so only a public https
  // deployment gets a webhook; others can add one later in the App settings.
  if (githubCanDeliverTo(webhookBase)) {
    manifest.hook_attributes = { url: `${webhookBase}/v1/webhooks/github`, active: true };
    manifest.default_events = events;
  }
  if (input.setupUrl) {
    manifest.setup_url = input.setupUrl;
    manifest.setup_on_update = true;
  }
  return manifest;
}

function githubCanDeliverTo(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return (
      url.protocol === "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      !url.hostname.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

export function personalAppManifestUrl(state: string): string {
  return `https://github.com/settings/apps/new?state=${state}`;
}

export function organizationAppManifestUrl(organization: string, state: string): string {
  return `https://github.com/organizations/${encodeURIComponent(organization)}/settings/apps/new?state=${state}`;
}

export function githubOAuthAuthorizeUrl(input: {
  clientId: string;
  state: string;
  redirectUri?: string;
}): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("state", input.state);
  if (input.redirectUri) {
    url.searchParams.set("redirect_uri", input.redirectUri);
  }
  return url.toString();
}

export function envLinesFromGitHubManifestConversion(payload: Record<string, unknown>): string[] {
  const settings = githubAppSettingsFromManifestConversion(payload);
  return Object.entries(settings).map(([key, value]) =>
    key === "OPENGENI_GITHUB_APP_PRIVATE_KEY"
      ? `${key}="${value.replace(/\n/g, "\\n")}"`
      : `${key}=${value}`,
  );
}

/** The settings a new App from the manifest flow needs, by setting name. */
export function githubAppSettingsFromManifestConversion(
  payload: Record<string, unknown>,
): Record<string, string> {
  const text = (value: unknown) => (value === undefined || value === null ? "" : String(value));
  return {
    OPENGENI_GITHUB_APP_ID: text(payload.id),
    OPENGENI_GITHUB_CLIENT_ID: text(payload.client_id),
    OPENGENI_GITHUB_CLIENT_SECRET: text(payload.client_secret),
    OPENGENI_GITHUB_APP_SLUG: text(payload.slug),
    OPENGENI_GITHUB_WEBHOOK_SECRET: text(payload.webhook_secret),
    OPENGENI_GITHUB_APP_PRIVATE_KEY: text(payload.pem),
  };
}

export async function convertGitHubAppManifest(code: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${githubApiBase}/app-manifests/${code}/conversions`, {
    method: "POST",
    headers: githubHeaders(undefined),
  });
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response));
  }
  const payload = await response.json();
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new GitHubAppApiError("GitHub returned an invalid manifest conversion payload");
  }
  return payload as Record<string, unknown>;
}
