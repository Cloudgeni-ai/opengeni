/**
 * Operator-owned OAuth client of the official Antigravity CLI. No project
 * enrollment, API key or credit route. Every request is written the way the
 * CLI writes it: its sign-in sequence, scopes, headers and form encoding.
 */
import {
  ANTIGRAVITY_BASE_URL,
  ANTIGRAVITY_GEMINI_SLUG,
  ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX,
  type Settings,
} from "@opengeni/config";
import {
  ANTIGRAVITY_BUSINESS_AICODE_URL,
  GO_HTTP_USER_AGENT,
  GOOGLE_USERINFO_URL,
  antigravityHeaders,
  antigravityWireFetch,
  isAntigravityClientIdentity,
  type AntigravityClientIdentity,
} from "@opengeni/antigravity-subscription";

export type AntigravityFetch = (url: string, init: RequestInit) => Promise<Response>;
export type AntigravitySettings = Pick<
  Settings,
  | "antigravitySubscriptionEnabled"
  | "antigravitySubscriptionModels"
  | "antigravityOAuthClientId"
  | "antigravityOAuthClientSecret"
  | "antigravityOAuthRedirectUri"
  | "antigravityClientVersion"
  | "antigravityClientBuild"
>;
export type AntigravityTokens = { accessToken: string; refreshToken: string; projectId: string };
export type AntigravitySignIn = {
  tokens: AntigravityTokens;
  expiresAt: Date;
  subject: string;
  email: string;
  plan: string | null;
  modelIds: string[];
};

export class AntigravityReloginRequired extends Error {
  constructor() {
    super("Reconnect your Google Antigravity account.");
  }
}

const CLOUD_CODE = `${ANTIGRAVITY_BASE_URL}/v1internal:`;
const AUTH = "https://www.googleapis.com/auth/";
/** The one scope the consent page asks for. */
const CONSENT_SCOPE = `${AUTH}flexible-api`;
/** The CLI narrows the grant per audience: first for Google account and quota services... */
const ACCOUNT_SCOPES = [
  "cloud-platform",
  "userinfo.email",
  "userinfo.profile",
  "experimentsandconfigs",
  "cclog",
];
/** ...then with the AI Code scope, which the model service needs. */
const SERVICE_SCOPES = [...ACCOUNT_SCOPES, "aicode"];
const scopeList = (names: string[]) => names.map((name) => AUTH + name).join(" ");
const unavailable = () => new Error("Google Antigravity sign-in is unavailable.");
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const identifier = (value: unknown) =>
  typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(value) ? value : null;

function oauthClient(settings: AntigravitySettings) {
  const {
    antigravityOAuthClientId: client_id,
    antigravityOAuthClientSecret: client_secret,
    antigravityOAuthRedirectUri: redirect_uri,
  } = settings;
  const identity = {
    version: settings.antigravityClientVersion ?? "",
    build: settings.antigravityClientBuild ?? "",
  };
  if (
    !settings.antigravitySubscriptionEnabled ||
    !client_id ||
    !client_secret ||
    !redirect_uri ||
    !isAntigravityClientIdentity(identity) ||
    !settings.antigravitySubscriptionModels.length
  )
    throw unavailable();
  return { client_id, client_secret, redirect_uri, identity };
}

/** Go's url.Values.Encode: keys sorted, query-escaped. */
function goQuery(values: Record<string, string>): string {
  return Object.keys(values)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(values[key]!)}`)
    .join("&")
    .replaceAll("%20", "+");
}

export function antigravityAuthorizationUrl(
  settings: AntigravitySettings,
  state: string,
  challenge: string,
) {
  const { client_id, redirect_uri } = oauthClient(settings);
  return `https://accounts.google.com/o/oauth2/auth?${goQuery({
    access_type: "offline",
    client_id,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "consent",
    redirect_uri,
    response_type: "code",
    scope: CONSENT_SCOPE,
    state,
  })}`;
}

// Fixed hosts and no redirects. Never propagate fetch or JSON errors (which
// may quote the request, response body or a credential).
async function request(
  send: AntigravityFetch,
  url: string,
  init: RequestInit,
  refresh = false,
  optional = false,
) {
  try {
    const response = await send(url, { ...init, signal: AbortSignal.timeout(15_000) });
    const text = await response.text();
    const data = record(text ? JSON.parse(text) : {});
    if (response.ok) return data;
    if (refresh && response.status === 400 && data.error === "invalid_grant")
      throw new AntigravityReloginRequired();
  } catch (error) {
    if (error instanceof AntigravityReloginRequired) throw error;
  }
  if (optional) return {};
  throw unavailable();
}

type Grant = { code: string; verifier: string } | { refreshToken: string; scope: string };

async function tokens(settings: AntigravitySettings, send: AntigravityFetch, grant: Grant) {
  const { client_id, client_secret, redirect_uri } = oauthClient(settings);
  const refresh = "refreshToken" in grant;
  const form = goQuery(
    refresh
      ? {
          client_id,
          client_secret,
          grant_type: "refresh_token",
          refresh_token: grant.refreshToken,
          scope: grant.scope,
        }
      : {
          client_id,
          client_secret,
          code: grant.code,
          code_verifier: grant.verifier,
          grant_type: "authorization_code",
          redirect_uri,
        },
  );
  const result = await request(
    send,
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "user-agent": GO_HTTP_USER_AGENT,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form,
    },
    refresh,
  );
  const accessToken = result.access_token;
  const refreshToken = result.refresh_token ?? (refresh ? grant.refreshToken : null);
  const ttl = result.expires_in;
  if (
    typeof accessToken !== "string" ||
    !accessToken.trim() ||
    typeof refreshToken !== "string" ||
    !refreshToken.trim() ||
    typeof ttl !== "number" ||
    !Number.isSafeInteger(ttl) ||
    ttl <= 0 ||
    ttl > 86_400 ||
    (result.token_type != null && String(result.token_type).toLowerCase() !== "bearer")
  )
    throw unavailable();
  return { accessToken, refreshToken, expiresAt: new Date(Date.now() + ttl * 1000) };
}

/** The access token the model service accepts: the CLI's AI Code audience grant. */
function serviceTokens(
  settings: AntigravitySettings,
  send: AntigravityFetch,
  refreshToken: string,
) {
  return tokens(settings, send, { refreshToken, scope: scopeList(SERVICE_SCOPES) });
}

export async function refreshAntigravityTokens(
  settings: AntigravitySettings,
  current: AntigravityTokens,
  send: AntigravityFetch = antigravityWireFetch,
) {
  const { accessToken, refreshToken, expiresAt } = await serviceTokens(
    settings,
    send,
    current.refreshToken,
  );
  return {
    credential: { accessToken, refreshToken, projectId: current.projectId },
    expiresAt,
    planType: null,
  };
}

export async function exchangeAntigravityCode(
  settings: AntigravitySettings,
  input: { code: string; verifier: string },
  send: AntigravityFetch = antigravityWireFetch,
): Promise<AntigravitySignIn> {
  const { identity } = oauthClient(settings);
  const granted = await tokens(settings, send, input);
  const { refreshToken } = granted;
  // The CLI's sign-in: narrow the grant for account services, look the user up,
  // check licenses, then narrow it again for the model service.
  const account = await tokens(settings, send, {
    refreshToken,
    scope: scopeList(ACCOUNT_SCOPES),
  });
  const identityToken = account.accessToken;
  const service = await serviceTokens(settings, send, refreshToken);
  const profile = await request(send, GOOGLE_USERINFO_URL, {
    method: "GET",
    headers: { "user-agent": GO_HTTP_USER_AGENT, authorization: `Bearer ${identityToken}` },
  });
  const subject = identifier(profile.id);
  const email = profile.email;
  if (
    !subject ||
    profile.verified_email !== true ||
    typeof email !== "string" ||
    email.length > 320 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)
  )
    throw unavailable();
  const signedOut = (token: string, json: boolean) =>
    antigravityHeaders(identity, token, { json, signedIn: false });
  await request(
    send,
    `${ANTIGRAVITY_BUSINESS_AICODE_URL}/v1beta:fetchLicenses`,
    { method: "GET", headers: signedOut(identityToken, false) },
    false,
    true,
  );
  const discover = (token: string, method: string, body: Record<string, unknown>) =>
    request(send, CLOUD_CODE + method, {
      method: "POST",
      headers: signedOut(token, true),
      body: JSON.stringify(body),
    });
  const load = () =>
    discover(service.accessToken, "loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } });
  await load();
  const final = await serviceTokens(settings, send, refreshToken);
  const loaded = await discover(final.accessToken, "loadCodeAssist", {
    metadata: { ideType: "ANTIGRAVITY" },
  });
  const project = loaded.cloudaicompanionProject;
  const projectId = identifier(typeof project === "string" ? project : record(project).id);
  if (!projectId) throw unavailable();
  const plan = identifier(record(loaded.paidTier).id) ?? identifier(record(loaded.currentTier).id);
  const available = record(
    (await discover(final.accessToken, "fetchAvailableModels", { project: projectId })).models,
  );
  const modelIds = settings.antigravitySubscriptionModels
    .filter((slug) => {
      if (!ANTIGRAVITY_GEMINI_SLUG.test(slug) || !Object.hasOwn(available, slug)) return false;
      const model = available[slug];
      if (model === null || typeof model !== "object" || Array.isArray(model)) return false;
      const descriptor = record(model);
      return (
        descriptor.isDisabled !== true &&
        descriptor.disabled !== true &&
        descriptor.isInternal !== true &&
        descriptor.isHidden !== true &&
        descriptor.isAvailable !== false &&
        descriptor.requiresCredits !== true &&
        descriptor.isCreditOnly !== true
      );
    })
    .map((slug) => ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX + slug);
  if (!modelIds.length) throw unavailable();
  return {
    tokens: { accessToken: final.accessToken, refreshToken, projectId },
    expiresAt: final.expiresAt,
    subject,
    email,
    plan,
    modelIds,
  };
}

export type { AntigravityClientIdentity };
