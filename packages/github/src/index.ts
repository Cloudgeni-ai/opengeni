import type { Settings } from "@opengeni/config";
import type {
  GitHubAppRepositoryBranchPage,
  GitHubInstallationBindingCandidate,
  GitHubInstallationBindingProof,
  GitHubRepository,
  GitHubRepositoryPermissions,
  GitHubUserInstallationAccess,
  GitHubUserRepositoryAccess,
  VerificationSecrets,
} from "@opengeni/contracts";
import type { VerifyPublicGitHubRepositoryRefResponse } from "@opengeni/contracts/github-repository-contracts";
import {
  parseCanonicalGitHubRepositoryUrl,
  type CanonicalGitHubRepository,
} from "@opengeni/contracts/github-repository";
import { readResponseTextBounded } from "@opengeni/network";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";

const githubApiBase = "https://api.github.com";
const githubApiVersion = "2022-11-28";
const githubTokenMintTimeoutMs = 60_000;
/** Bound for the server-side repository-id lookup at turn start (mint + read). */
export const githubRepositoryLookupTimeoutMs = 10_000;
export const githubRepositoryBranchesTimeoutMs = 10_000;
const githubRepositoryBranchesResponseMaxBytes = 256 * 1024;
export const githubPublicRepositoryVerificationTimeoutMs = 10_000;
const githubPublicRepositoryVerificationResponseMaxBytes = 128 * 1024;
const githubInstallationTokenResponseMaxBytes = 64 * 1024;
const githubErrorResponseMaxBytes = 64 * 1024;
const githubErrorMessageMaxLength = 1024;
export const stateMaxAgeSeconds = 60 * 60;
const pkcs8PrivateKeyHeader = `-----BEGIN ${"PRIVATE KEY"}-----`;
const rsaPrivateKeyHeader = `-----BEGIN ${"RSA PRIVATE KEY"}-----`;

const PERSONAL_GITHUB_GIT_BROKER_TOKEN_PREFIX = "oggh1";
const PERSONAL_GITHUB_GIT_BROKER_KEY_CONTEXT = "opengeni:personal-github:git-broker:v1";
export const PERSONAL_GITHUB_GIT_BROKER_TOKEN_TTL_SECONDS = 5 * 60;

export type PersonalGitHubGitBrokerRepositoryClaim = {
  repositoryId: string;
  fullName: string;
  canonicalUrl: string;
  ref: string;
  access: "read" | "write";
  selectionGeneration: number;
  routeId: string;
};

export type PersonalGitHubGitBrokerClaims = {
  version: 1;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  rootSessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
  originWorkspaceId: string;
  connectionId: string;
  connectionAuthorityGeneration: number;
  ownerSubjectId: string;
  credentialBindingId: string;
  selectionGeneration: number;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
};

export function personalGitHubGitBrokerRouteId(
  secret: string,
  input: Omit<PersonalGitHubGitBrokerClaims, "nonce" | "issuedAt" | "expiresAt"> & {
    repository: Omit<PersonalGitHubGitBrokerRepositoryClaim, "routeId">;
  },
): string {
  const hmac = createHmac("sha256", personalGitHubGitBrokerKey(secret));
  for (const value of [
    String(input.version),
    input.accountId,
    input.workspaceId,
    input.sessionId,
    input.rootSessionId,
    input.turnId,
    input.attemptId,
    String(input.executionGeneration),
    input.originWorkspaceId,
    input.connectionId,
    String(input.connectionAuthorityGeneration),
    input.ownerSubjectId,
    input.credentialBindingId,
    String(input.selectionGeneration),
    input.repository.repositoryId,
    input.repository.fullName,
    input.repository.canonicalUrl,
    input.repository.ref,
    input.repository.access,
    String(input.repository.selectionGeneration),
  ]) {
    const bytes = Buffer.from(value, "utf8");
    hmac.update(Buffer.from(String(bytes.byteLength), "ascii"));
    hmac.update(":");
    hmac.update(bytes);
    hmac.update(";");
  }
  return hmac.digest("base64url");
}

/**
 * Seal exact Git broker authority into a confidential, authenticated bearer.
 * The payload is encrypted rather than merely signed so tenant, session,
 * connection, and repository identities are not readable from the sandbox's
 * short-lived token file.
 */
export function sealPersonalGitHubGitBrokerClaims(
  secret: string,
  claims: PersonalGitHubGitBrokerClaims,
): string {
  assertPersonalGitHubGitBrokerClaims(claims);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", personalGitHubGitBrokerKey(secret), iv);
  cipher.setAAD(Buffer.from(PERSONAL_GITHUB_GIT_BROKER_TOKEN_PREFIX, "ascii"));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(claims), "utf8"), cipher.final()]);
  return [
    PERSONAL_GITHUB_GIT_BROKER_TOKEN_PREFIX,
    iv.toString("base64url"),
    ciphertext.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
  ].join(".");
}

export function openPersonalGitHubGitBrokerClaims(
  secret: string,
  token: string,
  nowSeconds = Math.floor(Date.now() / 1_000),
): PersonalGitHubGitBrokerClaims | null {
  const [prefix, encodedIv, encodedCiphertext, encodedTag, extra] = token.split(".");
  if (
    prefix !== PERSONAL_GITHUB_GIT_BROKER_TOKEN_PREFIX ||
    !encodedIv ||
    !encodedCiphertext ||
    !encodedTag ||
    extra !== undefined
  ) {
    return null;
  }
  try {
    const iv = Buffer.from(encodedIv, "base64url");
    const ciphertext = Buffer.from(encodedCiphertext, "base64url");
    const tag = Buffer.from(encodedTag, "base64url");
    if (iv.byteLength !== 12 || tag.byteLength !== 16 || ciphertext.byteLength > 4_096) {
      return null;
    }
    const decipher = createDecipheriv("aes-256-gcm", personalGitHubGitBrokerKey(secret), iv);
    decipher.setAAD(Buffer.from(PERSONAL_GITHUB_GIT_BROKER_TOKEN_PREFIX, "ascii"));
    decipher.setAuthTag(tag);
    const payload = JSON.parse(
      Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"),
    ) as unknown;
    assertPersonalGitHubGitBrokerClaims(payload);
    if (payload.issuedAt > nowSeconds + 60 || nowSeconds >= payload.expiresAt) return null;
    if (payload.expiresAt - payload.issuedAt > PERSONAL_GITHUB_GIT_BROKER_TOKEN_TTL_SECONDS) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

/**
 * The nonce prefix of a pass only a Connected Machine's gh proxy holds: it is
 * sent to the machine's agent beside the command, never in a command's
 * environment. Only such a pass is renewed, so a pass copied from a command's
 * environment still expires within minutes.
 */
export const PERSONAL_GITHUB_GATEWAY_PROXY_NONCE_PREFIX = "ghproxy.";

/** Whether `claims` are a gh proxy pass's (see the prefix above). */
export function isPersonalGitHubGatewayProxyClaims(claims: PersonalGitHubGitBrokerClaims): boolean {
  return claims.nonce.startsWith(PERSONAL_GITHUB_GATEWAY_PROXY_NONCE_PREFIX);
}

/** `claims` with a new gh proxy nonce; the other claims are unchanged. */
export function personalGitHubGatewayProxyClaims(
  claims: PersonalGitHubGitBrokerClaims,
): PersonalGitHubGitBrokerClaims {
  return {
    ...claims,
    nonce: `${PERSONAL_GITHUB_GATEWAY_PROXY_NONCE_PREFIX}${randomBytes(24).toString("base64url")}`,
  };
}

/**
 * A gh proxy pass for the same claims and lifetime as the command pass
 * `pass`, or null when `pass` can't be opened.
 */
export function sealPersonalGitHubGatewayProxyPass(secret: string, pass: string): string | null {
  const claims = openPersonalGitHubGitBrokerClaims(secret, pass);
  return claims
    ? sealPersonalGitHubGitBrokerClaims(secret, personalGitHubGatewayProxyClaims(claims))
    : null;
}

function personalGitHubGitBrokerKey(secret: string): Buffer {
  const normalized = secret.trim();
  if (!normalized) throw new Error("personal GitHub Git broker signing secret is unavailable");
  return createHash("sha256")
    .update(PERSONAL_GITHUB_GIT_BROKER_KEY_CONTEXT, "utf8")
    .update("\0", "utf8")
    .update(normalized, "utf8")
    .digest();
}

function assertPersonalGitHubGitBrokerClaims(
  value: unknown,
): asserts value is PersonalGitHubGitBrokerClaims {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("invalid personal GitHub Git broker claims");
  }
  const claims = value as Record<string, unknown>;
  const expectedKeys = new Set([
    "version",
    "accountId",
    "workspaceId",
    "sessionId",
    "rootSessionId",
    "turnId",
    "attemptId",
    "executionGeneration",
    "originWorkspaceId",
    "connectionId",
    "connectionAuthorityGeneration",
    "ownerSubjectId",
    "credentialBindingId",
    "selectionGeneration",
    "nonce",
    "issuedAt",
    "expiresAt",
  ]);
  const strings = [
    "accountId",
    "workspaceId",
    "sessionId",
    "rootSessionId",
    "turnId",
    "attemptId",
    "originWorkspaceId",
    "connectionId",
    "ownerSubjectId",
    "credentialBindingId",
    "nonce",
  ];
  if (
    claims.version !== 1 ||
    strings.some(
      (field) =>
        typeof claims[field] !== "string" ||
        claims[field].length === 0 ||
        claims[field].length > (field === "ownerSubjectId" ? 512 : 128),
    ) ||
    !positiveIntegerClaim(claims.executionGeneration) ||
    !positiveIntegerClaim(claims.connectionAuthorityGeneration) ||
    !positiveIntegerClaim(claims.selectionGeneration) ||
    !positiveIntegerClaim(claims.issuedAt) ||
    !positiveIntegerClaim(claims.expiresAt) ||
    Object.keys(claims).some((key) => !expectedKeys.has(key))
  ) {
    throw new Error("invalid personal GitHub Git broker claims");
  }
}

function positiveIntegerClaim(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export class GitHubAppConfigurationError extends Error {
  constructor(readonly missing: string[]) {
    super("GitHub App is not configured");
  }
}

export class GitHubAppApiError extends Error {
  override name = "GitHubAppApiError";

  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

export type GitHubPublicRepositoryVerificationErrorCode =
  | "invalid_input"
  | "unavailable"
  | "provider_unavailable";

export class GitHubPublicRepositoryVerificationError extends Error {
  constructor(
    readonly code: GitHubPublicRepositoryVerificationErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GitHubPublicRepositoryVerificationError";
  }
}

export type GitHubInstallationAuthorityFailure =
  | "authority_denied"
  | "authority_unavailable"
  | "installation_missing"
  | "installation_suspended"
  | "repository_access_empty";

export class GitHubInstallationAuthorityError extends GitHubAppApiError {
  constructor(
    readonly reason: GitHubInstallationAuthorityFailure,
    message: string,
    status: number | null = null,
  ) {
    super(message, status);
  }
}

export type GitHubAppInstallationSummary = {
  installationId: number;
  accountId: number;
  accountLogin: string | null;
  accountType: string | null;
  suspended: boolean;
};

export type GitHubSignedStatePayload = {
  nonce: string;
  iat: number;
  accountId?: string;
  workspaceId?: string;
  [key: string]: unknown;
};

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

function githubAppTokenMissingSettings(settings: GitHubAppSigningSettings): string[] {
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

/** One secret, or a ring: the first signs, any verifies (the rest are being retired). */
type SignedStateSecrets = VerificationSecrets;

function signedStateSecretList(secrets: SignedStateSecrets): readonly string[] {
  return typeof secrets === "string" ? [secrets] : secrets;
}

export function createSignedState(
  secrets: SignedStateSecrets,
  payloadOrNow: Record<string, unknown> | number = {},
  nowArg = Math.floor(Date.now() / 1000),
): string {
  const payloadInput = typeof payloadOrNow === "number" ? {} : payloadOrNow;
  const now = typeof payloadOrNow === "number" ? payloadOrNow : nowArg;
  const payload = {
    ...payloadInput,
    nonce: randomBytes(16).toString("base64url"),
    iat: now,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const secret = signedStateSecretList(secrets)[0];
  if (!secret) throw new Error("signed state secret is missing");
  return `${encoded}.${signStatePayload(encoded, secret)}`;
}

export function readSignedState(
  state: string,
  secrets: SignedStateSecrets,
  now = Math.floor(Date.now() / 1000),
): GitHubSignedStatePayload | null {
  const payload = inspectSignedState(state, secrets);
  if (!payload) return null;
  const age = now - payload.iat;
  return age >= 0 && age <= stateMaxAgeSeconds ? payload : null;
}

/**
 * Verifies a signed state's signature and shape without its age limit.
 *
 * Only for explaining a failed callback (for example "this link expired" and
 * which workspace page to return to). An aged payload is never authority: every
 * authorizing read uses {@link readSignedState} or its own stricter lifetime.
 */
export function inspectSignedState(
  state: string,
  secrets: SignedStateSecrets,
): GitHubSignedStatePayload | null {
  const [encoded, signature] = state.split(".", 2);
  if (!encoded || !signature) {
    return null;
  }
  if (
    !signedStateSecretList(secrets).some((secret) =>
      safeEqual(signature, signStatePayload(encoded, secret)),
    )
  ) {
    return null;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    !payload ||
    typeof payload !== "object" ||
    typeof (payload as { iat?: unknown }).iat !== "number" ||
    typeof (payload as { nonce?: unknown }).nonce !== "string"
  ) {
    return null;
  }
  return payload as GitHubSignedStatePayload;
}

export function verifySignedState(
  state: string,
  secrets: SignedStateSecrets,
  now = Math.floor(Date.now() / 1000),
): boolean {
  return readSignedState(state, secrets, now) !== null;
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

export async function listGitHubAppInstallationSummaries(
  settings: Settings,
): Promise<GitHubAppInstallationSummary[]> {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const jwt = await createGitHubAppJwt(settings);
  const installations = await listInstallations(jwt);
  return installations.map(installationSummaryFromPayload);
}

export async function getGitHubAppInstallationSummary(
  settings: Settings,
  installationId: number,
): Promise<GitHubAppInstallationSummary | null> {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const jwt = await createGitHubAppJwt(settings);
  const installation = await getInstallation(jwt, installationId);
  return installation ? installationSummaryFromPayload(installation) : null;
}

export async function verifyGitHubInstallationAccessForUser(
  settings: Settings,
  input: {
    code: string;
    installationId: number;
  },
): Promise<GitHubAppInstallationSummary> {
  const token = await exchangeGitHubOAuthCodeForUserToken(settings, input.code);
  const installations = await listUserAccessibleInstallations(token);
  const installation = installations.find(
    (candidate) => candidate.installationId === input.installationId,
  );
  if (!installation) {
    throw new GitHubAppApiError("GitHub installation is not accessible to the installing user");
  }
  return installation;
}

/**
 * Exchange a GitHub App user-authorization code and discover the installations
 * and repositories the user can explicitly access. This is compatibility
 * discovery metadata only: visibility and repository permission bits do not
 * prove that the human may install, configure, or bind the App installation.
 * No production binding path may treat this result as authority.
 */
export async function authorizeGitHubAppUser(
  settings: Settings,
  input: { code: string },
): Promise<GitHubUserInstallationAccess[]> {
  const token = await exchangeGitHubOAuthCodeForUserToken(settings, input.code);
  const installations = await listUserAccessibleInstallations(token);
  return await Promise.all(
    installations.map(async (installation) => ({
      ...installation,
      repositories: installation.suspended
        ? []
        : await listUserInstallationRepositories(token, installation),
    })),
  );
}

/**
 * Prove current GitHub installation authority without treating repository
 * administration or installation visibility as delegation authority.
 *
 * GitHub exposes an exact personal-account owner through the authenticated
 * user's immutable id. For organizations, GitHub's authenticated membership
 * endpoint exposes active owners as role=admin. GitHub does not expose an
 * equivalent current-authority receipt for App Managers, so that case remains
 * unsupported and fails closed.
 */
export async function authorizeGitHubInstallationBinding(
  settings: Settings,
  input: { code: string; installationId: number },
): Promise<GitHubInstallationBindingProof> {
  const userToken = await exchangeGitHubOAuthCodeForUserToken(settings, input.code);
  const actor = await getAuthenticatedGitHubUser(userToken);
  const visibleInstallations = await listUserAccessibleInstallations(userToken);
  const visible = visibleInstallations.find(
    (installation) => installation.installationId === input.installationId,
  );
  if (!visible) {
    throw new GitHubInstallationAuthorityError(
      "authority_denied",
      "GitHub did not associate this installation with the authorized user",
    );
  }

  const jwt = await createGitHubAppJwt(settings);
  const livePayload = (await listInstallations(jwt)).find(
    (installation) => asInt(installation.id) === input.installationId,
  );
  if (!livePayload) {
    throw new GitHubInstallationAuthorityError(
      "installation_missing",
      "GitHub App installation was deleted or is not owned by this App",
    );
  }
  const installation = installationSummaryFromPayload(livePayload);
  if (
    installation.accountId !== visible.accountId ||
    installation.accountLogin !== visible.accountLogin ||
    installation.accountType !== visible.accountType
  ) {
    throw new GitHubInstallationAuthorityError(
      "authority_denied",
      "GitHub installation identity changed during authorization",
    );
  }
  if (installation.suspended) {
    throw new GitHubInstallationAuthorityError(
      "installation_suspended",
      "GitHub App installation is suspended",
    );
  }

  let authorityKind: GitHubInstallationBindingProof["authorityKind"];
  if (installation.accountType === "User" && actor.id === installation.accountId) {
    authorityKind = "personal_owner";
  } else if (installation.accountType === "Organization" && installation.accountLogin) {
    await assertActiveOrganizationOwner(
      userToken,
      installation.accountId,
      installation.accountLogin,
    );
    authorityKind = "organization_owner";
  } else {
    throw new GitHubInstallationAuthorityError(
      "authority_denied",
      "Only a GitHub personal-account owner or organization owner may bind an installation",
    );
  }

  const installationToken = await createInstallationToken(jwt, {
    installationId: installation.installationId,
  });
  const repositories = await listInstallationRepositories(
    installationToken.token,
    installation.installationId,
    { login: installation.accountLogin, type: installation.accountType },
  );
  if (repositories.length === 0) {
    throw new GitHubInstallationAuthorityError(
      "repository_access_empty",
      "GitHub App installation does not currently grant access to any repositories",
    );
  }
  if (authorityKind === "organization_owner") {
    // Repository enumeration is an async provider boundary. Re-read the live
    // owner tuple after it so a role revoked after the chooser proof cannot be
    // durably bound with a later, misleading authority timestamp.
    await assertActiveOrganizationOwner(
      userToken,
      installation.accountId,
      installation.accountLogin!,
    );
  }
  return {
    actorId: actor.id,
    actorLogin: actor.login,
    authorityKind,
    installation,
    repositories,
  };
}

/**
 * Discover existing installations that the freshly authorized GitHub human
 * can bind as an exact personal owner or active organization owner.
 *
 * `GET /user/installations` is discovery input only. Every candidate is
 * cross-checked against the App's live installation inventory and an
 * organization candidate requires a live `state=active, role=admin`
 * membership proof. The later exact authorization still re-runs the complete
 * proof immediately before the durable bind.
 */
export async function discoverGitHubInstallationBindingCandidates(
  settings: Settings,
  input: { code: string },
): Promise<GitHubInstallationBindingCandidate[]> {
  const userToken = await exchangeGitHubOAuthCodeForUserToken(settings, input.code);
  const actor = await getAuthenticatedGitHubUser(userToken);
  const visibleInstallations = await listUserAccessibleInstallations(userToken);
  const jwt = await createGitHubAppJwt(settings);
  const liveInstallations = new Map(
    (await listInstallations(jwt)).map((payload) => {
      const installation = installationSummaryFromPayload(payload);
      return [installation.installationId, installation] as const;
    }),
  );
  const candidates: GitHubInstallationBindingCandidate[] = [];

  for (const visible of visibleInstallations) {
    const installation = liveInstallations.get(visible.installationId);
    if (
      !installation ||
      installation.suspended ||
      installation.accountId !== visible.accountId ||
      installation.accountLogin !== visible.accountLogin ||
      installation.accountType !== visible.accountType
    ) {
      continue;
    }
    if (installation.accountType === "User" && actor.id === installation.accountId) {
      candidates.push({ installation, authorityKind: "personal_owner" });
      continue;
    }
    if (installation.accountType !== "Organization" || !installation.accountLogin) {
      continue;
    }
    try {
      await assertActiveOrganizationOwner(
        userToken,
        installation.accountId,
        installation.accountLogin,
      );
      candidates.push({ installation, authorityKind: "organization_owner" });
    } catch (error) {
      if (
        error instanceof GitHubInstallationAuthorityError &&
        error.reason === "authority_unavailable"
      ) {
        continue;
      }
      if (
        error instanceof GitHubInstallationAuthorityError &&
        error.reason === "authority_denied"
      ) {
        continue;
      }
      throw error;
    }
  }

  return candidates.sort((left, right) =>
    (left.installation.accountLogin ?? "").localeCompare(right.installation.accountLogin ?? ""),
  );
}

export async function listGitHubAppRepositories(
  settings: Settings,
  input: {
    installationIds?: number[];
  } = {},
): Promise<GitHubRepository[]> {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  return await listGitHubAppRepositoriesWithSigningSettings(settings, input);
}

/** List repositories for a separately registered App that needs only signing credentials. */
export async function listGitHubAppRepositoriesWithSigningSettings(
  settings: GitHubAppSigningSettings,
  input: {
    installationIds?: number[];
  } = {},
): Promise<GitHubRepository[]> {
  const missing = githubAppTokenMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const allowedInstallations = input.installationIds ? new Set(input.installationIds) : null;
  if (allowedInstallations && allowedInstallations.size === 0) {
    return [];
  }
  const jwt = await createGitHubAppJwt(settings);
  // One cap on GitHub requests in flight for the whole listing, shared by
  // every installation (the no-IDs path lists all of the App's installations).
  // Only leaf requests take a slot, so tasks waiting on each other never hold one.
  const limit = createRequestLimiter(GITHUB_LISTING_REQUEST_CONCURRENCY);
  // Named installations are read one by one rather than paging through every
  // installation of the App.
  const installations = allowedInstallations
    ? (
        await Promise.all(
          [...allowedInstallations].map(async (installationId) =>
            Number.isSafeInteger(installationId) && installationId > 0
              ? await limit(() => getInstallation(jwt, installationId))
              : null,
          ),
        )
      ).filter((installation): installation is Record<string, unknown> => installation !== null)
    : await listInstallations(jwt);
  // Installations are independent, so they are listed concurrently; the
  // result is sorted, so it does not depend on which answers first.
  const lists = await Promise.all(
    installations.map(async (installation): Promise<GitHubRepository[]> => {
      if (installation.suspended_at) {
        return [];
      }
      const installationId = asInt(installation.id);
      if (installationId === null) {
        return [];
      }
      if (allowedInstallations && !allowedInstallations.has(installationId)) {
        return [];
      }
      const account =
        typeof installation.account === "object" && installation.account
          ? (installation.account as Record<string, unknown>)
          : {};
      const token = await limit(() => createInstallationToken(jwt, { installationId }));
      return await listInstallationRepositories(token.token, installationId, account, limit);
    }),
  );
  const repositories = lists.flat();
  repositories.sort((left, right) => left.fullName.localeCompare(right.fullName));
  return repositories;
}

export type GitHubAppInstallationRepositoryLookupInput = {
  installationId: number;
  owner: string;
  name: string;
};

export type GitHubAppInstallationRepositoryLookup = (
  input: GitHubAppInstallationRepositoryLookupInput,
) => Promise<GitHubRepository | null>;

/**
 * Resolve one `owner/name` repository through an exact App installation and
 * return GitHub's stable repository identity, or null when that installation
 * cannot see the repository. The server-side lookup token never leaves the
 * caller and grants nothing by itself: the workspace allowlist decides whether
 * the returned id may mint a sandbox-bound token.
 */
export async function getGitHubAppInstallationRepository(
  settings: Settings,
  input: GitHubAppInstallationRepositoryLookupInput,
): Promise<GitHubRepository | null> {
  return await createGitHubAppInstallationRepositoryLookup(settings)(input);
}

/**
 * One lookup client that reuses a server-side installation token per
 * installation for its lifetime (one worker turn), so several bare repository
 * URIs from the same installation cost one mint plus one read each.
 */
export function createGitHubAppInstallationRepositoryLookup(
  settings: Settings,
): GitHubAppInstallationRepositoryLookup {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const tokens = new Map<number, Promise<GitHubAppInstallationToken>>();
  const installationToken = (installationId: number): Promise<GitHubAppInstallationToken> => {
    let pending = tokens.get(installationId);
    if (!pending) {
      // Metadata-read only: the lookup needs the repository id, never contents.
      // Bounded well below the sandbox mint timeout so a slow GitHub cannot
      // hold turn start; the caller proceeds bare on expiry.
      pending = createGitHubAppJwt(settings).then((jwt) =>
        createInstallationToken(jwt, {
          installationId,
          permissions: { metadata: "read" },
          timeoutMs: githubRepositoryLookupTimeoutMs,
        }),
      );
      pending.catch(() => tokens.delete(installationId));
      tokens.set(installationId, pending);
    }
    return pending;
  };
  return async (input) => {
    const owner = input.owner.trim();
    const name = input.name.trim();
    if (
      !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(owner) ||
      !/^[A-Za-z0-9._-]+$/u.test(name)
    ) {
      return null;
    }
    const token = await installationToken(input.installationId);
    const response = await fetch(
      `${githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
      {
        headers: githubHeaders(token.token),
        signal: AbortSignal.timeout(githubRepositoryLookupTimeoutMs),
      },
    );
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
    }
    const payload = await response.json();
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new GitHubAppApiError("GitHub returned an invalid repository payload");
    }
    const record = payload as Record<string, unknown>;
    const account =
      record.owner && typeof record.owner === "object" && !Array.isArray(record.owner)
        ? (record.owner as Record<string, unknown>)
        : {};
    return repositoryFromPayload(record, input.installationId, account);
  };
}

/**
 * The repositories among `repositoryIds` that this App installation can no
 * longer mint a token for, because the repository was deleted, removed from
 * the installation, or the installation itself is gone. It asks exactly the
 * question the sandbox token mint asks: one metadata-read token scoped to the
 * whole list, and only when GitHub refuses that, one probe per repository to
 * find which. The probe tokens never leave this function and grant nothing.
 * Any other failure (timeout, 5xx, rate limit) throws, because it proves
 * nothing about a single repository.
 */
export async function findInaccessibleGitHubAppInstallationRepositories(
  settings: Settings,
  input: { installationId: number; repositoryIds: number[]; signal?: AbortSignal },
): Promise<number[]> {
  input.signal?.throwIfAborted();
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  const repositoryIds = [...new Set(input.repositoryIds)];
  if (
    !Number.isSafeInteger(input.installationId) ||
    input.installationId <= 0 ||
    repositoryIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
  ) {
    throw new GitHubAppApiError("GitHub repository access check requires positive integer ids");
  }
  if (repositoryIds.length === 0) return [];
  const jwt = await createGitHubAppJwt(settings);
  const probe = async (ids: number[]): Promise<"accessible" | "inaccessible" | "gone"> => {
    input.signal?.throwIfAborted();
    try {
      await createInstallationToken(jwt, {
        installationId: input.installationId,
        repositoryIds: ids,
        permissions: { metadata: "read" },
        timeoutMs: githubRepositoryLookupTimeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      return "accessible";
    } catch (error) {
      input.signal?.throwIfAborted();
      if (error instanceof GitHubAppApiError) {
        // 422: at least one repository does not exist or is not accessible to
        // the installation. 404: the installation itself no longer exists.
        if (error.status === 422) return "inaccessible";
        if (error.status === 404) return "gone";
      }
      throw error;
    }
  };
  const all = await probe(repositoryIds);
  if (all === "accessible") return [];
  if (all === "gone" || repositoryIds.length === 1) return repositoryIds;
  // Healthy installations still take exactly one batch probe. A 422 is the
  // expensive exceptional path: admit individual probes lazily, stop admitting
  // after cancellation/outage, and join every request already sent.
  const outcomes: Array<{ id: number; outcome: "accessible" | "inaccessible" | "gone" }> = [];
  let next = 0;
  let failed = false;
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(8, repositoryIds.length) }, async () => {
      while (!failed && next < repositoryIds.length) {
        const index = next++;
        const id = repositoryIds[index]!;
        try {
          outcomes[index] = { id, outcome: await probe([id]) };
        } catch (error) {
          failed = true;
          throw error;
        }
      }
    }),
  );
  const failure = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  if (failure) throw failure.reason;
  input.signal?.throwIfAborted();
  if (outcomes.some(({ outcome }) => outcome === "gone")) return repositoryIds;
  return outcomes.flatMap(({ id, outcome }) => (outcome === "accessible" ? [] : [id]));
}

/**
 * List one bounded page of branch suggestions with an exact repository-scoped
 * installation token. The token remains local to this server-side helper and
 * is never returned in repository or branch metadata.
 */
export async function listGitHubAppRepositoryBranches(
  settings: Settings,
  input: {
    installationId: number;
    repositoryId: number;
    page: number;
    limit: number;
  },
): Promise<GitHubAppRepositoryBranchPage> {
  if (
    !Number.isSafeInteger(input.installationId) ||
    input.installationId <= 0 ||
    !Number.isSafeInteger(input.repositoryId) ||
    input.repositoryId <= 0 ||
    !Number.isSafeInteger(input.page) ||
    input.page <= 0 ||
    input.page > 10_000 ||
    !Number.isSafeInteger(input.limit) ||
    input.limit <= 0 ||
    input.limit > 100
  ) {
    throw new GitHubAppApiError("GitHub branch lookup requires bounded exact repository input");
  }
  const minted = await createGitHubAppInstallationTokenWithSigningSettings(settings, {
    installationId: input.installationId,
    repositoryIds: [input.repositoryId],
    permissions: { contents: "read", metadata: "read" },
    timeoutMs: githubRepositoryBranchesTimeoutMs,
  });
  const repositoryResponse = await githubRepositoryBranchesFetch(
    new URL(`${githubApiBase}/repositories/${input.repositoryId}`),
    minted.token,
    "GitHub repository branch identity",
  );
  const repositoryPayload = await githubResponseJsonBounded(
    repositoryResponse,
    "GitHub repository branch identity response",
  );
  if (
    !repositoryPayload ||
    typeof repositoryPayload !== "object" ||
    Array.isArray(repositoryPayload)
  ) {
    throw new GitHubAppApiError("GitHub returned an invalid repository branch identity payload");
  }
  const repository = repositoryPayload as Record<string, unknown>;
  const repositoryId = asInt(repository.id);
  const fullName = typeof repository.full_name === "string" ? repository.full_name : "";
  const defaultBranch =
    typeof repository.default_branch === "string" ? repository.default_branch : "";
  const coordinates = fullName.split("/");
  if (
    repositoryId !== input.repositoryId ||
    coordinates.length !== 2 ||
    !coordinates[0] ||
    !coordinates[1] ||
    defaultBranch.length === 0 ||
    defaultBranch.length > 1024
  ) {
    throw new GitHubAppApiError("GitHub returned an invalid repository branch identity payload");
  }
  const branchUrl = new URL(
    `${githubApiBase}/repos/${encodeURIComponent(coordinates[0])}/${encodeURIComponent(coordinates[1])}/branches`,
  );
  branchUrl.searchParams.set("page", String(input.page));
  branchUrl.searchParams.set("per_page", String(input.limit));
  const branchesResponse = await githubRepositoryBranchesFetch(
    branchUrl,
    minted.token,
    "GitHub repository branches",
  );
  const branchPayload = await githubResponseJsonBounded(
    branchesResponse,
    "GitHub repository branches response",
  );
  if (!Array.isArray(branchPayload) || branchPayload.length > input.limit) {
    throw new GitHubAppApiError("GitHub returned an invalid repository branches payload");
  }
  const branches: string[] = [];
  const seen = new Set<string>();
  for (const value of branchPayload) {
    const name =
      value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>).name
        : null;
    if (typeof name !== "string" || name.length === 0 || name.length > 1024 || seen.has(name)) {
      throw new GitHubAppApiError("GitHub returned an invalid repository branches payload");
    }
    seen.add(name);
    branches.push(name);
  }
  return {
    installationId: input.installationId,
    repositoryId: input.repositoryId,
    defaultBranch,
    branches,
    nextPage: branchPayload.length === input.limit && input.page < 10_000 ? input.page + 1 : null,
  };
}

/** At most this many candidate branch names are checked per lookup. */
const GITHUB_BRANCH_CANDIDATE_LIMIT = 10;

/** Whether git accepts `name` as a branch name (the rules of `git check-ref-format --branch`). */
export function isGitBranchName(name: string): boolean {
  if (name.length === 0 || name === "@" || name.startsWith("-")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  if (name.includes("..") || name.includes("//") || name.includes("@{")) return false;
  if (/[\u0000-\u0020\u007f~^:?*[\\]/u.test(name)) return false;
  return name.split("/").every((part) => !part.startsWith(".") && !part.endsWith(".lock"));
}

/**
 * The longest of `candidates` that is a branch of one exact repository, or
 * null when none is. Each candidate is checked by name (no listing), so a
 * branch on any page is found. Uses one read-only installation token scoped
 * to `repositoryId`, which never leaves this helper.
 */
export async function findGitHubAppRepositoryBranch(
  settings: Settings,
  input: {
    installationId: number;
    repositoryId: number;
    candidates: readonly string[];
    /** Stops the lookup's GitHub requests (each also has its own timeout). */
    signal?: AbortSignal | undefined;
  },
): Promise<string | null> {
  const requested = [...new Set(input.candidates)];
  if (
    !Number.isSafeInteger(input.installationId) ||
    input.installationId <= 0 ||
    !Number.isSafeInteger(input.repositoryId) ||
    input.repositoryId <= 0 ||
    requested.length === 0 ||
    requested.length > GITHUB_BRANCH_CANDIDATE_LIMIT ||
    requested.some((name) => name.length > 1024)
  ) {
    throw new GitHubAppApiError("GitHub branch lookup requires bounded exact repository input");
  }
  // Only names git accepts as a branch reach a request URL: a `.` or `..`
  // part would resolve to another GitHub API path that receives the token.
  // An empty name or one with a control character is skipped the same way,
  // so one bad candidate never stops the others.
  const candidates = requested.filter(isGitBranchName);
  if (candidates.length === 0) return null;
  if (input.signal?.aborted) throw new GitHubAppApiError("GitHub branch lookup was stopped");
  const minted = await createGitHubAppInstallationTokenWithSigningSettings(settings, {
    installationId: input.installationId,
    repositoryIds: [input.repositoryId],
    permissions: { contents: "read", metadata: "read" },
    timeoutMs: githubRepositoryBranchesTimeoutMs,
    ...(input.signal ? { signal: input.signal } : {}),
  });
  const identity = await githubResponseJsonBounded(
    await githubRepositoryBranchesFetch(
      new URL(`${githubApiBase}/repositories/${input.repositoryId}`),
      minted.token,
      "GitHub repository branch identity",
      input.signal,
    ),
    "GitHub repository branch identity response",
  );
  const record =
    identity && typeof identity === "object" && !Array.isArray(identity)
      ? (identity as Record<string, unknown>)
      : {};
  const coordinates = typeof record.full_name === "string" ? record.full_name.split("/") : [];
  if (
    asInt(record.id) !== input.repositoryId ||
    coordinates.length !== 2 ||
    !coordinates[0] ||
    !coordinates[1]
  ) {
    throw new GitHubAppApiError("GitHub returned an invalid repository branch identity payload");
  }
  const base = `${githubApiBase}/repos/${encodeURIComponent(coordinates[0])}/${encodeURIComponent(coordinates[1])}/branches`;
  const found = await Promise.all(
    candidates.map(async (name) => {
      const path = name.split("/").map(encodeURIComponent).join("/");
      let response: Response;
      try {
        response = await fetch(new URL(`${base}/${path}`), {
          headers: githubHeaders(minted.token),
          redirect: "manual",
          signal: githubRepositoryBranchesSignal(input.signal),
        });
      } catch {
        throw new GitHubAppApiError("GitHub repository branch request failed");
      }
      if (response.status === 404) {
        await response.body?.cancel();
        return false;
      }
      if (!response.ok) {
        throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
      }
      const payload = await githubResponseJsonBounded(
        response,
        "GitHub repository branch response",
      );
      return (
        payload !== null &&
        typeof payload === "object" &&
        (payload as Record<string, unknown>).name === name
      );
    }),
  );
  let longest: string | null = null;
  candidates.forEach((name, index) => {
    if (found[index] && (longest === null || name.length > longest.length)) longest = name;
  });
  return longest;
}

/**
 * Verify one exact anonymous github.com repository and ref. The provider URL
 * is derived only from strict canonical coordinates, follows no redirects,
 * sends no credentials, and bounds both request time and response bytes.
 */
export async function verifyPublicGitHubRepositoryRef(
  input: { repository: CanonicalGitHubRepository; ref: string },
  fetchImpl: typeof fetch = fetch,
): Promise<VerifyPublicGitHubRepositoryRefResponse> {
  const ref = input.ref.trim();
  if (!ref || ref.length > 1024 || /[\u0000-\u001f\u007f]/u.test(ref)) {
    throw new GitHubPublicRepositoryVerificationError(
      "invalid_input",
      "Enter a branch, tag, or commit SHA.",
    );
  }
  const repositoryUrl = new URL(
    `${githubApiBase}/repos/${encodeURIComponent(input.repository.owner)}/${encodeURIComponent(input.repository.name)}`,
  );
  const repositoryPayload = await anonymousGitHubJson(
    fetchImpl,
    repositoryUrl,
    "GitHub repository",
  );
  if (
    !repositoryPayload ||
    typeof repositoryPayload !== "object" ||
    Array.isArray(repositoryPayload)
  ) {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      "GitHub returned an invalid repository response.",
    );
  }
  const repository = repositoryPayload as Record<string, unknown>;
  const fullName = typeof repository.full_name === "string" ? repository.full_name : "";
  const defaultBranch =
    typeof repository.default_branch === "string" ? repository.default_branch : "";
  const privateRepository = repository.private;
  if (
    !Number.isSafeInteger(repository.id) ||
    Number(repository.id) <= 0 ||
    privateRepository !== false ||
    !fullName ||
    fullName.toLowerCase() !== input.repository.fullName.toLowerCase() ||
    !defaultBranch ||
    defaultBranch.length > 1024
  ) {
    throw new GitHubPublicRepositoryVerificationError(
      "unavailable",
      "That GitHub repository is private or unavailable.",
    );
  }
  let canonical: CanonicalGitHubRepository;
  try {
    canonical = parseCanonicalGitHubRepositoryUrl(`https://github.com/${fullName}`);
  } catch {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      "GitHub returned an invalid repository identity.",
    );
  }
  const commitUrl = new URL(
    `${githubApiBase}/repos/${encodeURIComponent(canonical.owner)}/${encodeURIComponent(canonical.name)}/commits/${encodeURIComponent(ref)}`,
  );
  const commitPayload = await anonymousGitHubJson(fetchImpl, commitUrl, "GitHub repository ref");
  const commitSha =
    commitPayload && typeof commitPayload === "object" && !Array.isArray(commitPayload)
      ? (commitPayload as Record<string, unknown>).sha
      : null;
  if (typeof commitSha !== "string" || !/^[0-9a-f]{40}$/u.test(commitSha)) {
    throw new GitHubPublicRepositoryVerificationError(
      "unavailable",
      "That branch, tag, or commit SHA is not available on the public repository.",
    );
  }
  return {
    ...canonical,
    defaultBranch,
    ref,
    commitSha,
  };
}

export async function createGitHubAppInstallationToken(
  settings: Settings,
  input: {
    installationId: number;
    repositoryIds: number[];
  },
): Promise<string> {
  return (await createGitHubAppInstallationTokenWithExpiry(settings, input)).token;
}

export type GitHubAppInstallationToken = {
  token: string;
  expiresAt: string | null;
};

export async function createGitHubAppInstallationTokenWithExpiry(
  settings: Settings,
  input: {
    installationId: number;
    repositoryIds: number[];
  },
): Promise<GitHubAppInstallationToken> {
  const missing = githubAppMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  return await createGitHubAppInstallationTokenWithSigningSettings(settings, input);
}

/** Mint for a separately registered App without requiring unrelated OAuth settings. */
export async function createGitHubAppInstallationTokenWithSigningSettings(
  settings: GitHubAppSigningSettings,
  input: {
    installationId: number;
    repositoryIds: number[];
    permissions?: Record<string, "read" | "write">;
    timeoutMs?: number;
    /** Stops the mint request (it also has its own timeout). */
    signal?: AbortSignal;
  },
): Promise<GitHubAppInstallationToken> {
  const missing = githubAppTokenMissingSettings(settings);
  if (missing.length > 0) {
    throw new GitHubAppConfigurationError(missing);
  }
  if (!Array.isArray(input.repositoryIds)) {
    throw new GitHubAppApiError(
      "GitHub installation token mint requires an explicit, unique repository allowlist",
    );
  }
  const repositoryIds = [...new Set(input.repositoryIds)];
  if (
    !Number.isSafeInteger(input.installationId) ||
    input.installationId <= 0 ||
    repositoryIds.length === 0 ||
    repositoryIds.length !== input.repositoryIds.length ||
    repositoryIds.some((id) => !Number.isSafeInteger(id) || id <= 0)
  ) {
    throw new GitHubAppApiError(
      "GitHub installation token mint requires an explicit, unique repository allowlist",
    );
  }
  const jwt = await createGitHubAppJwt(settings);
  return await createInstallationToken(jwt, {
    installationId: input.installationId,
    repositoryIds,
    ...(input.permissions ? { permissions: input.permissions } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
  });
}

export function githubAppBotIdentity(settings: Settings): { name: string; email: string } | null {
  const appId = settings.githubAppId?.trim();
  const slug = settings.githubAppSlug?.trim();
  if (!appId || !slug) {
    return null;
  }
  const login = `${slug}[bot]`;
  return {
    name: login,
    email: `${appId}+${login}@users.noreply.github.com`,
  };
}

export const GITHUB_APP_BOT_IDENTITY_UNAVAILABLE_WARNING =
  "github_app_bot_identity_unavailable" as const;

type GitHubAppFetch = (url: string, init: RequestInit) => Promise<Response>;

async function githubAppRequest(
  settings: GitHubAppSigningSettings,
  path: string,
  init: { method?: "GET" | "PATCH" | "POST"; body?: unknown; timeoutMs?: number },
  fetchImpl: GitHubAppFetch,
): Promise<Response> {
  const jwt = await createGitHubAppJwt(settings);
  return await fetchImpl(`${githubApiBase}${path}`, {
    method: init.method ?? "GET",
    headers: {
      ...(githubHeaders(jwt) as Record<string, string>),
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
  });
}

/** Where the App sends its webhooks and which events it is subscribed to. */
export type GitHubAppWebhookSetup = {
  /** The webhook URL; null when the App has none. */
  webhookUrl: string | null;
  events: string[];
};

export async function getGitHubAppWebhookSetup(
  settings: GitHubAppSigningSettings,
  fetchImpl: GitHubAppFetch = fetch,
): Promise<GitHubAppWebhookSetup> {
  const app = await githubAppRequest(settings, "/app", {}, fetchImpl);
  if (!app.ok) throw new GitHubAppApiError(await githubErrorMessage(app), app.status);
  const appPayload = (await app.json()) as { events?: unknown };
  const events = Array.isArray(appPayload.events)
    ? appPayload.events.filter((event): event is string => typeof event === "string")
    : [];
  const config = await githubAppRequest(settings, "/app/hook/config", {}, fetchImpl);
  if (config.status === 404) return { webhookUrl: null, events };
  if (!config.ok) throw new GitHubAppApiError(await githubErrorMessage(config), config.status);
  const url = ((await config.json()) as { url?: unknown }).url;
  return { webhookUrl: typeof url === "string" && url.trim() ? url.trim() : null, events };
}

/** One attempt GitHub made to deliver one of the App's webhooks. */
export type GitHubAppWebhookDeliveryAttempt = {
  /**
   * @deprecated GitHub's ids are past 2^53, so this number can be rounded to
   * another attempt's id; use `attemptId`.
   */
  id: number;
  /**
   * The attempt's exact id in decimal, which a redelivery request names; set
   * on every attempt `listGitHubAppWebhookDeliveries` returns.
   */
  attemptId?: string;
  /** The delivery's id (`X-GitHub-Delivery`), the same for every attempt of it. */
  guid: string;
  deliveredAt: Date;
  redelivery: boolean;
  /** The receiver's HTTP status; 0 when GitHub got no response. */
  statusCode: number;
  event: string;
};

/** An attempt as `listGitHubAppWebhookDeliveries` returns it: with its exact id. */
export type ListedGitHubAppWebhookDeliveryAttempt = GitHubAppWebhookDeliveryAttempt & {
  attemptId: string;
};

/**
 * One page of the App's recent webhook delivery attempts, newest first.
 * GitHub keeps them for three days. `cursor` continues from a previous page.
 * Pages deep into a busy App's record can take GitHub many seconds, so this
 * waits longer than other App requests.
 */
export async function listGitHubAppWebhookDeliveries(
  settings: GitHubAppSigningSettings,
  input: { cursor?: string | null } = {},
  fetchImpl: GitHubAppFetch = fetch,
): Promise<{ attempts: ListedGitHubAppWebhookDeliveryAttempt[]; nextCursor: string | null }> {
  const query = new URLSearchParams({ per_page: "100" });
  if (input.cursor) query.set("cursor", input.cursor);
  const response = await githubAppRequest(
    settings,
    `/app/hook/deliveries?${query.toString()}`,
    { timeoutMs: 30_000 },
    fetchImpl,
  );
  if (!response.ok)
    throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
  const payload = parseJsonWithExactIds(await response.text());
  if (!Array.isArray(payload)) {
    throw new GitHubAppApiError("GitHub returned an invalid webhook deliveries payload");
  }
  const attempts: ListedGitHubAppWebhookDeliveryAttempt[] = [];
  for (const item of payload as Array<Record<string, unknown> | null>) {
    if (!item || typeof item !== "object") continue;
    const deliveredAt = typeof item.delivered_at === "string" ? new Date(item.delivered_at) : null;
    if (
      typeof item.id !== "string" ||
      !DECIMAL_ID.test(item.id) ||
      typeof item.guid !== "string" ||
      !deliveredAt ||
      Number.isNaN(deliveredAt.getTime())
    ) {
      continue;
    }
    attempts.push({
      id: Number(item.id),
      attemptId: item.id,
      guid: item.guid,
      deliveredAt,
      redelivery: item.redelivery === true,
      statusCode: typeof item.status_code === "number" ? item.status_code : 0,
      event: typeof item.event === "string" ? item.event : "",
    });
  }
  return { attempts, nextCursor: nextPageCursor(response.headers.get("link")) };
}

const DECIMAL_ID = /^\d{1,19}$/u;

/**
 * JSON whose integer `id` fields are kept as their exact decimal text: GitHub's
 * webhook delivery ids are past 2^53, and `JSON.parse` would round them to
 * another delivery's id. A `"id":` inside a string value is escaped (`\"id\":`),
 * so only real keys match.
 */
function parseJsonWithExactIds(text: string): unknown {
  try {
    return JSON.parse(text.replace(/("id"\s*:\s*)(-?\d+)(?=\s*[,}\]])/gu, '$1"$2"')) as unknown;
  } catch {
    throw new GitHubAppApiError("GitHub returned an invalid webhook deliveries payload");
  }
}

/** The `cursor` of a Link header's `rel="next"` page, if any. */
function nextPageCursor(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/u.exec(part.trim());
    if (!match) continue;
    try {
      return new URL(match[1]!).searchParams.get("cursor");
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Ask GitHub to deliver one of the App's webhooks again, by the id of an
 * attempt of it: in decimal (`attemptId`), since GitHub's ids are past 2^53.
 */
export async function redeliverGitHubAppWebhookDelivery(
  settings: GitHubAppSigningSettings,
  attemptId: string | number,
  fetchImpl: GitHubAppFetch = fetch,
): Promise<void> {
  // A number past 2^53 was already rounded to another attempt's id.
  const id =
    typeof attemptId === "number"
      ? Number.isSafeInteger(attemptId)
        ? String(attemptId)
        : ""
      : attemptId;
  if (!/^\d{1,21}$/u.test(id)) {
    throw new GitHubAppApiError("Invalid GitHub webhook delivery attempt id");
  }
  const response = await githubAppRequest(
    settings,
    `/app/hook/deliveries/${id}/attempts`,
    { method: "POST" },
    fetchImpl,
  );
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
  }
}

/** Point the App's webhook at `url`, signed with `secret`. */
export async function setGitHubAppWebhookUrl(
  settings: GitHubAppSigningSettings,
  input: { url: string; secret: string },
  fetchImpl: GitHubAppFetch = fetch,
): Promise<void> {
  const response = await githubAppRequest(
    settings,
    "/app/hook/config",
    { method: "PATCH", body: { url: input.url, content_type: "json", secret: input.secret } },
    fetchImpl,
  );
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
  }
}

/**
 * Non-secret health posture for the stable sandbox Git identity. API-direct
 * attach and worker-turn startup must add the same identity keys. A complete
 * deployment-level author identity is sufficient because committer values
 * default to it; otherwise a partially configured workspace GitHub App must
 * surface that its bot identity cannot be derived.
 */
export function githubAppBotIdentityWarnings(
  settings: Settings,
): Array<typeof GITHUB_APP_BOT_IDENTITY_UNAVAILABLE_WARNING> {
  const workspaceAppConfigured = [
    settings.githubAppId,
    settings.githubClientId,
    settings.githubClientSecret,
    settings.githubAppSlug,
    settings.githubWebhookSecret,
    settings.githubAppPrivateKey,
  ].some((value) => typeof value === "string" && value.trim().length > 0);
  const explicitGitIdentityConfigured =
    typeof settings.gitAuthorName === "string" &&
    settings.gitAuthorName.trim().length > 0 &&
    typeof settings.gitAuthorEmail === "string" &&
    settings.gitAuthorEmail.trim().length > 0;
  if (
    !workspaceAppConfigured ||
    explicitGitIdentityConfigured ||
    githubAppBotIdentity(settings) !== null
  ) {
    return [];
  }
  return [GITHUB_APP_BOT_IDENTITY_UNAVAILABLE_WARNING];
}

async function createGitHubAppJwt(settings: GitHubAppSigningSettings): Promise<string> {
  const privateKey = normalizeGitHubAppPrivateKey(settings.githubAppPrivateKey ?? "");
  const appId = settings.githubAppId?.trim();
  if (!appId || !privateKey) {
    throw new GitHubAppConfigurationError(githubAppTokenMissingSettings(settings));
  }
  const key = await importPKCS8(privateKey, "RS256");
  const now = Math.floor(Date.now() / 1000);
  return await new SignJWT({})
    .setProtectedHeader({ alg: "RS256" })
    .setIssuedAt(now - 60)
    .setExpirationTime(now + 9 * 60)
    .setIssuer(appId)
    .sign(key);
}

async function listInstallations(token: string): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (let page = 1; ; page += 1) {
    const payload = await githubGet("/app/installations", token, {
      per_page: "100",
      page: String(page),
    });
    if (!Array.isArray(payload)) {
      throw new GitHubAppApiError("GitHub returned an invalid installations payload");
    }
    out.push(
      ...payload.filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === "object" && !Array.isArray(item)),
      ),
    );
    if (payload.length < 100) {
      return out;
    }
  }
}

/** One installation of the App, or null when GitHub does not know it. */
async function getInstallation(
  jwt: string,
  installationId: number,
): Promise<Record<string, unknown> | null> {
  let payload: unknown;
  try {
    payload = await githubGet(`/app/installations/${installationId}`, jwt);
  } catch (error) {
    if (error instanceof GitHubAppApiError && error.status === 404) return null;
    throw error;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new GitHubAppApiError("GitHub returned an invalid installation payload");
  }
  return payload as Record<string, unknown>;
}

async function exchangeGitHubOAuthCodeForUserToken(
  settings: Settings,
  code: string,
): Promise<string> {
  if (!settings.githubClientId || !settings.githubClientSecret) {
    throw new GitHubAppConfigurationError(githubAppMissingSettings(settings));
  }
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      client_id: settings.githubClientId,
      client_secret: settings.githubClientSecret,
      code,
    }),
  });
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response));
  }
  const payload = await response.json();
  if (!payload || typeof payload !== "object" || typeof payload.access_token !== "string") {
    throw new GitHubAppApiError("GitHub returned an invalid OAuth token payload");
  }
  return payload.access_token;
}

async function getAuthenticatedGitHubUser(token: string): Promise<{ id: number; login: string }> {
  const payload = await githubGet("/user", token);
  const id = payload && typeof payload === "object" ? asInt(payload.id) : null;
  const login =
    payload && typeof payload === "object" && typeof payload.login === "string"
      ? payload.login
      : null;
  if (id === null || !login) {
    throw new GitHubAppApiError("GitHub returned an invalid authenticated user payload");
  }
  return { id, login };
}

async function getAuthenticatedOrganizationMembership(
  token: string,
  organizationLogin: string,
): Promise<{ organizationId: number; role: string; state: string }> {
  let payload: any;
  try {
    payload = await githubGet(
      `/user/memberships/orgs/${encodeURIComponent(organizationLogin)}`,
      token,
    );
  } catch (error) {
    if (error instanceof GitHubAppApiError) {
      throw new GitHubInstallationAuthorityError(
        "authority_unavailable",
        "GitHub could not prove current organization-owner membership",
        error.status,
      );
    }
    throw error;
  }
  const organization =
    payload && typeof payload === "object" && payload.organization ? payload.organization : null;
  const organizationId =
    organization && typeof organization === "object" ? asInt(organization.id) : null;
  if (
    organizationId === null ||
    typeof payload?.role !== "string" ||
    typeof payload?.state !== "string"
  ) {
    throw new GitHubInstallationAuthorityError(
      "authority_unavailable",
      "GitHub returned an invalid organization membership proof",
    );
  }
  return { organizationId, role: payload.role, state: payload.state };
}

async function assertActiveOrganizationOwner(
  token: string,
  organizationId: number,
  organizationLogin: string,
): Promise<void> {
  const membership = await getAuthenticatedOrganizationMembership(token, organizationLogin);
  if (
    membership.organizationId !== organizationId ||
    membership.state !== "active" ||
    membership.role !== "admin"
  ) {
    throw new GitHubInstallationAuthorityError(
      "authority_denied",
      "Only an active GitHub organization owner may bind this installation",
    );
  }
}

async function listUserAccessibleInstallations(
  token: string,
): Promise<GitHubAppInstallationSummary[]> {
  const out: GitHubAppInstallationSummary[] = [];
  for (let page = 1; ; page += 1) {
    const payload = await githubGet("/user/installations", token, {
      per_page: "100",
      page: String(page),
    });
    const installations: unknown[] | null =
      payload && typeof payload === "object" && Array.isArray(payload.installations)
        ? (payload.installations as unknown[])
        : null;
    if (!installations) {
      throw new GitHubAppApiError("GitHub returned an invalid user installations payload");
    }
    out.push(
      ...installations
        .filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object" && !Array.isArray(item)),
        )
        .map(installationSummaryFromPayload),
    );
    if (installations.length < 100) {
      return out;
    }
  }
}

async function listUserInstallationRepositories(
  token: string,
  installation: GitHubAppInstallationSummary,
): Promise<GitHubUserRepositoryAccess[]> {
  const out: GitHubUserRepositoryAccess[] = [];
  const account = {
    ...(installation.accountLogin ? { login: installation.accountLogin } : {}),
    ...(installation.accountType ? { type: installation.accountType } : {}),
  };
  for (let page = 1; ; page += 1) {
    const payload = await githubGet(
      `/user/installations/${installation.installationId}/repositories`,
      token,
      { per_page: "100", page: String(page) },
    );
    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      !Array.isArray(payload.repositories)
    ) {
      throw new GitHubAppApiError(
        "GitHub returned an invalid user installation repositories payload",
      );
    }
    for (const repository of payload.repositories) {
      if (!repository || typeof repository !== "object" || Array.isArray(repository)) {
        continue;
      }
      const record = repository as Record<string, unknown>;
      out.push({
        ...repositoryFromPayload(record, installation.installationId, account),
        permissions: repositoryPermissionsFromPayload(record.permissions),
      });
    }
    if (payload.repositories.length < 100) {
      return out;
    }
  }
}

async function createInstallationToken(
  appJwt: string,
  input: {
    installationId: number;
    repositoryIds?: number[];
    /** Narrow the token below the installation's granted permissions. */
    permissions?: Record<string, "read" | "write">;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<GitHubAppInstallationToken> {
  const body: Record<string, unknown> = {};
  if (input.repositoryIds && input.repositoryIds.length > 0) {
    body.repository_ids = input.repositoryIds;
  }
  if (input.permissions && Object.keys(input.permissions).length > 0) {
    body.permissions = input.permissions;
  }
  const scoped = Object.keys(body).length > 0;
  const response = await fetch(
    `${githubApiBase}/app/installations/${input.installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        ...githubHeaders(appJwt),
        ...(scoped ? { "Content-Type": "application/json" } : {}),
      },
      redirect: "manual",
      signal: input.signal
        ? AbortSignal.any([
            input.signal,
            AbortSignal.timeout(input.timeoutMs ?? githubTokenMintTimeoutMs),
          ])
        : AbortSignal.timeout(input.timeoutMs ?? githubTokenMintTimeoutMs),
      ...(scoped ? { body: JSON.stringify(body) } : {}),
    },
  );
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(
      await readResponseTextBounded(
        response,
        githubInstallationTokenResponseMaxBytes,
        "GitHub installation token response",
      ),
    ) as unknown;
  } catch {
    throw new GitHubAppApiError("GitHub returned an invalid installation token payload");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new GitHubAppApiError("GitHub returned an invalid installation token payload");
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.token !== "string") {
    throw new GitHubAppApiError("GitHub returned an invalid installation token payload");
  }
  return {
    token: record.token,
    expiresAt: typeof record.expires_at === "string" ? record.expires_at : null,
  };
}

async function listInstallationRepositories(
  token: string,
  installationId: number,
  account: Record<string, unknown>,
  limit: RequestLimiter = (request) => request(),
): Promise<GitHubRepository[]> {
  const readPage = async (page: number) => {
    const payload = await limit(() =>
      githubGet("/installation/repositories", token, {
        per_page: String(INSTALLATION_REPOSITORY_PAGE_SIZE),
        page: String(page),
      }),
    );
    if (
      !payload ||
      typeof payload !== "object" ||
      Array.isArray(payload) ||
      !Array.isArray(payload.repositories)
    ) {
      throw new GitHubAppApiError("GitHub returned an invalid repositories payload");
    }
    const repositories: GitHubRepository[] = [];
    for (const repo of payload.repositories) {
      if (repo && typeof repo === "object" && !Array.isArray(repo)) {
        repositories.push(
          repositoryFromPayload(repo as Record<string, unknown>, installationId, account),
        );
      }
    }
    const totalCount = asInt(payload.total_count);
    return {
      repositories,
      full: payload.repositories.length >= INSTALLATION_REPOSITORY_PAGE_SIZE,
      totalCount,
    };
  };
  const first = await readPage(1);
  const out = [...first.repositories];
  if (!first.full) return out;
  // The first page says how many pages there are: read the rest concurrently
  // (a few at a time) instead of one round trip after another. The same pages
  // are read either way; if the count grew meanwhile, keep paging after them.
  const knownPages =
    first.totalCount !== null ? Math.ceil(first.totalCount / INSTALLATION_REPOSITORY_PAGE_SIZE) : 1;
  let page = 2;
  let lastFull = true;
  while (page <= knownPages && lastFull) {
    const batch = Array.from(
      { length: Math.min(INSTALLATION_REPOSITORY_PAGE_CONCURRENCY, knownPages - page + 1) },
      (_, index) => page + index,
    );
    const results = await Promise.all(batch.map(readPage));
    for (const result of results) {
      out.push(...result.repositories);
      lastFull = result.full;
      if (!lastFull) break;
    }
    page += batch.length;
  }
  while (lastFull) {
    const result = await readPage(page);
    out.push(...result.repositories);
    lastFull = result.full;
    page += 1;
  }
  return out;
}

const INSTALLATION_REPOSITORY_PAGE_SIZE = 100;
const INSTALLATION_REPOSITORY_PAGE_CONCURRENCY = 8;
const GITHUB_LISTING_REQUEST_CONCURRENCY = 8;

type RequestLimiter = <T>(request: () => Promise<T>) => Promise<T>;

/** At most `max` requests run at once; the rest start in arrival order. */
function createRequestLimiter(max: number): RequestLimiter {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(request: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      active += 1;
    }
    try {
      return await request();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

function installationSummaryFromPayload(
  payload: Record<string, unknown>,
): GitHubAppInstallationSummary {
  const installationId = asInt(payload.id);
  if (installationId === null) {
    throw new GitHubAppApiError("GitHub returned an installation without id");
  }
  const account =
    typeof payload.account === "object" && payload.account
      ? (payload.account as Record<string, unknown>)
      : {};
  const accountId = asInt(account.id);
  if (accountId === null) {
    throw new GitHubAppApiError("GitHub returned an installation without an account id");
  }
  return {
    installationId,
    accountId,
    accountLogin: typeof account.login === "string" ? account.login : null,
    accountType: typeof account.type === "string" ? account.type : null,
    suspended: Boolean(payload.suspended_at),
  };
}

async function githubGet(
  path: string,
  token: string,
  params: Record<string, string> = {},
): Promise<any> {
  const url = new URL(`${githubApiBase}${path}`);
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  const response = await fetch(url, { headers: githubHeaders(token) });
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
  }
  return await response.json();
}

async function githubRepositoryBranchesFetch(
  url: URL,
  token: string,
  label: string,
  signal?: AbortSignal,
): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: githubHeaders(token),
      redirect: "manual",
      signal: githubRepositoryBranchesSignal(signal),
    });
  } catch {
    throw new GitHubAppApiError(`${label} request failed`);
  }
  if (!response.ok) {
    throw new GitHubAppApiError(await githubErrorMessage(response), response.status);
  }
  return response;
}

/** The branch requests' own timeout, ended early by the caller's signal. */
function githubRepositoryBranchesSignal(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(githubRepositoryBranchesTimeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function githubResponseJsonBounded(response: Response, label: string): Promise<unknown> {
  try {
    return JSON.parse(
      await readResponseTextBounded(response, githubRepositoryBranchesResponseMaxBytes, label),
    ) as unknown;
  } catch {
    throw new GitHubAppApiError(`${label} was invalid or too large`);
  }
}

async function anonymousGitHubJson(
  fetchImpl: typeof fetch,
  url: URL,
  label: string,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: githubHeaders(),
      redirect: "manual",
      signal: AbortSignal.timeout(githubPublicRepositoryVerificationTimeoutMs),
    });
  } catch {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      `${label} verification is temporarily unavailable.`,
    );
  }
  if (response.status === 404) {
    throw new GitHubPublicRepositoryVerificationError(
      "unavailable",
      label === "GitHub repository"
        ? "That GitHub repository is private or unavailable."
        : "That branch, tag, or commit SHA is not available on the public repository.",
      response.status,
    );
  }
  if (!response.ok) {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      response.status === 429
        ? "GitHub is temporarily rate limited. Try again shortly."
        : `${label} verification is temporarily unavailable.`,
      response.status,
    );
  }
  try {
    return JSON.parse(
      await readResponseTextBounded(
        response,
        githubPublicRepositoryVerificationResponseMaxBytes,
        `${label} verification response`,
      ),
    ) as unknown;
  } catch {
    throw new GitHubPublicRepositoryVerificationError(
      "provider_unavailable",
      `${label} verification returned an invalid response.`,
    );
  }
}

function repositoryFromPayload(
  payload: Record<string, unknown>,
  installationId: number,
  account: Record<string, unknown>,
): GitHubRepository {
  const id = asInt(payload.id);
  const fullName = String(payload.full_name ?? "");
  if (id === null || !fullName) {
    throw new GitHubAppApiError("GitHub returned a repository without id/full_name");
  }
  return {
    id,
    installationId,
    fullName,
    name: String(payload.name ?? fullName.split("/").at(-1) ?? fullName),
    private: Boolean(payload.private),
    htmlUrl: String(payload.html_url ?? `https://github.com/${fullName}`),
    cloneUrl: String(payload.clone_url ?? `https://github.com/${fullName}.git`),
    defaultBranch: String(payload.default_branch ?? "main"),
    accountLogin: String(account.login ?? fullName.split("/", 1)[0]),
    accountType: typeof account.type === "string" ? account.type : null,
    ...(typeof payload.archived === "boolean" ? { archived: payload.archived } : {}),
    ...(typeof payload.size === "number" && Number.isInteger(payload.size) && payload.size >= 0
      ? { sizeKb: payload.size }
      : {}),
  };
}

function repositoryPermissionsFromPayload(payload: unknown): GitHubRepositoryPermissions {
  const permissions =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : {};
  return {
    admin: permissions.admin === true,
    maintain: permissions.maintain === true,
    push: permissions.push === true,
    triage: permissions.triage === true,
    pull: permissions.pull === true,
  };
}

function githubHeaders(token?: string): HeadersInit {
  return {
    Accept: "application/vnd.github+json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    "X-GitHub-Api-Version": githubApiVersion,
  };
}

async function githubErrorMessage(response: Response): Promise<string> {
  let text: string;
  try {
    text = await readResponseTextBounded(
      response,
      githubErrorResponseMaxBytes,
      "GitHub error response",
    );
  } catch {
    return `GitHub API ${response.status}`;
  }
  try {
    const payload = JSON.parse(text) as unknown;
    if (payload && typeof payload === "object" && "message" in payload) {
      return `GitHub API ${response.status}: ${String(
        (payload as Record<string, unknown>).message,
      ).slice(0, githubErrorMessageMaxLength)}`;
    }
  } catch {
    // Fall through to the bounded text body.
  }
  return `GitHub API ${response.status}: ${text.slice(0, githubErrorMessageMaxLength)}`;
}

export function normalizeGitHubAppPrivateKey(value: string): string {
  const privateKey = value.trim().replace(/\\n/g, "\n");
  if (!privateKey || privateKey.startsWith(pkcs8PrivateKeyHeader)) {
    return privateKey;
  }
  if (privateKey.startsWith(rsaPrivateKeyHeader)) {
    return createPrivateKey(privateKey).export({ type: "pkcs8", format: "pem" }).toString();
  }
  return privateKey;
}

function signStatePayload(encoded: string, secret: string): string {
  return createHmac("sha256", secret).update(encoded).digest("base64url");
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function asInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return Number(value);
  }
  return null;
}
