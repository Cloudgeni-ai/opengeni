/** Operator-owned web OAuth client. No project enrollment, API key or credit route. */
import {
  ANTIGRAVITY_BASE_URL,
  ANTIGRAVITY_GEMINI_SLUG,
  ANTIGRAVITY_SUBSCRIPTION_MODEL_ID_PREFIX,
  type Settings,
} from "@opengeni/config";

export type AntigravityFetch = (url: string, init: RequestInit) => Promise<Response>;
export type AntigravitySettings = Pick<
  Settings,
  | "antigravitySubscriptionEnabled"
  | "antigravitySubscriptionModels"
  | "antigravityOAuthClientId"
  | "antigravityOAuthClientSecret"
  | "antigravityOAuthRedirectUri"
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
const SCOPES = "openid email https://www.googleapis.com/auth/cloud-platform";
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
  if (
    !settings.antigravitySubscriptionEnabled ||
    !client_id ||
    !client_secret ||
    !redirect_uri ||
    !settings.antigravitySubscriptionModels.length
  )
    throw unavailable();
  return { client_id, client_secret, redirect_uri };
}

export function antigravityAuthorizationUrl(
  settings: AntigravitySettings,
  state: string,
  challenge: string,
) {
  const { client_id, redirect_uri } = oauthClient(settings);
  const params = new URLSearchParams({
    client_id,
    redirect_uri,
    response_type: "code",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: "consent select_account",
    scope: SCOPES,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

// Fixed hosts and no redirects. Never propagate fetch or JSON errors (which
// may quote the request, response body or a credential).
async function request(send: AntigravityFetch, url: string, init: RequestInit, refresh = false) {
  try {
    const response = await send(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const data = record(await response.json());
    if (response.ok) return data;
    if (refresh && response.status === 400 && data.error === "invalid_grant")
      throw new AntigravityReloginRequired();
  } catch (error) {
    if (error instanceof AntigravityReloginRequired) throw error;
  }
  throw unavailable();
}

async function tokens(
  settings: AntigravitySettings,
  send: AntigravityFetch,
  grant: { code: string; verifier: string } | { refreshToken: string },
) {
  const { client_id, client_secret, redirect_uri } = oauthClient(settings);
  const refresh = "refreshToken" in grant;
  const body = new URLSearchParams(
    refresh
      ? { client_id, client_secret, grant_type: "refresh_token", refresh_token: grant.refreshToken }
      : {
          client_id,
          client_secret,
          redirect_uri,
          grant_type: "authorization_code",
          code: grant.code,
          code_verifier: grant.verifier,
        },
  );
  const result = await request(
    send,
    "https://oauth2.googleapis.com/token",
    { method: "POST", body },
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

export async function refreshAntigravityTokens(
  settings: AntigravitySettings,
  current: AntigravityTokens,
  send: AntigravityFetch = fetch,
) {
  const { accessToken, refreshToken, expiresAt } = await tokens(settings, send, {
    refreshToken: current.refreshToken,
  });
  return {
    credential: { accessToken, refreshToken, projectId: current.projectId },
    expiresAt,
    planType: null,
  };
}

export async function exchangeAntigravityCode(
  settings: AntigravitySettings,
  input: { code: string; verifier: string },
  send: AntigravityFetch = fetch,
): Promise<AntigravitySignIn> {
  const { accessToken, refreshToken, expiresAt } = await tokens(settings, send, input);
  const authorization = `Bearer ${accessToken}`;
  const identity = await request(send, "https://openidconnect.googleapis.com/v1/userinfo", {
    method: "GET",
    headers: { authorization },
  });
  const subject = identifier(identity.sub);
  const email = identity.email;
  if (
    !subject ||
    identity.email_verified !== true ||
    typeof email !== "string" ||
    email.length > 320 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)
  )
    throw unavailable();
  const discover = (method: string, body: Record<string, unknown>) =>
    request(send, CLOUD_CODE + method, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const loaded = await discover("loadCodeAssist", { metadata: {} });
  const project = loaded.cloudaicompanionProject;
  const projectId = identifier(typeof project === "string" ? project : record(project).id);
  if (!projectId) throw unavailable();
  const plan = identifier(record(loaded.paidTier).id) ?? identifier(record(loaded.currentTier).id);
  const available = record((await discover("fetchAvailableModels", { project: projectId })).models);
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
    tokens: { accessToken, refreshToken, projectId },
    expiresAt,
    subject,
    email,
    plan,
    modelIds,
  };
}
