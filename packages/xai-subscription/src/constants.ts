// Verified against xAI's public OIDC discovery document and the Grok CLI.

export const XAI_OAUTH_ISSUER = "https://auth.x.ai";
export const XAI_OAUTH_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
export const XAI_OAUTH_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "grok-cli:access",
  "api:access",
] as const;
export const XAI_DEVICE_AUTHORIZATION_URL = `${XAI_OAUTH_ISSUER}/oauth2/device/code`;
export const XAI_TOKEN_URL = `${XAI_OAUTH_ISSUER}/oauth2/token`;
export const XAI_USERINFO_URL = `${XAI_OAUTH_ISSUER}/oauth2/userinfo`;
export const XAI_DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

// Subscription inference goes through the Grok CLI session proxy. The existing
// xai/* API-key provider continues to use api.x.ai and remains a distinct rail.
export const XAI_SUBSCRIPTION_PROXY_BASE_URL = "https://cli-chat-proxy.grok.com/v1";
export const XAI_PUBLIC_API_BASE_URL = "https://api.x.ai/v1";
export const XAI_TOKEN_AUTH_HEADER_VALUE = "xai-grok-cli";
// The Grok CLI release Opengeni presents. xAI refuses clients below its
// minimum; scripts/xai-client-version-pin.ts keeps this on the current stable
// release, and client-version.ts adopts a higher minimum named by a refusal.
export const XAI_CLIENT_VERSION = "1.0.116";
export const XAI_CLIENT_MODE = "opengeni";

export const XAI_SUBSCRIPTION_PROVIDER_ID = "supergrok-subscription";
export const XAI_SUBSCRIPTION_MODEL_ID_PREFIX = "supergrok/";
export const XAI_SUBSCRIPTION_MODEL_SLUGS = ["grok-4.7"] as const;

// Static product limits used by the Opengeni catalog, matching the Codex seam.
export const XAI_SUBSCRIPTION_MODEL_CONTEXT_WINDOW_TOKENS = 500_000;
export const XAI_SUBSCRIPTION_EFFECTIVE_CONTEXT_PERCENT = 95;
export const XAI_SUBSCRIPTION_MODEL_EFFECTIVE_CONTEXT_WINDOW_TOKENS = Math.floor(
  (XAI_SUBSCRIPTION_MODEL_CONTEXT_WINDOW_TOKENS * XAI_SUBSCRIPTION_EFFECTIVE_CONTEXT_PERCENT) / 100,
);
export const XAI_SUBSCRIPTION_AUTO_COMPACTION_PERCENT = 80;
export const XAI_SUBSCRIPTION_MODEL_AUTO_COMPACT_TOKEN_LIMIT = Math.floor(
  (XAI_SUBSCRIPTION_MODEL_CONTEXT_WINDOW_TOKENS * XAI_SUBSCRIPTION_AUTO_COMPACTION_PERCENT) / 100,
);

export const XAI_IMAGE_MODEL = "grok-imagine-image-quality";
export const XAI_VIDEO_MODEL = "grok-imagine-video-1.5";

export const XAI_OAUTH_OPERATION_TIMEOUT_MS = 15_000;
export const XAI_REFRESH_WINDOW_MS = 2 * 60_000;
export const XAI_REFRESH_FALLBACK_MS = 60 * 60_000;
export const XAI_RESPONSE_STREAM_IDLE_TIMEOUT_MS = 5 * 60_000;
// A response that keeps sending only status events (`response.in_progress`,
// `ping`) is wedged: xAI streams reasoning as deltas, so a model at work sends
// model events. In completed SuperGrok requests (September to November 2026,
// grok-4.6 at xhigh and grok-4.7 at high, about 850 requests with their deltas
// recorded) the longest gap between model-progress events was 97 seconds and
// the longest whole response 134 seconds. Ten minutes, the same bound as other
// Responses streams, leaves ample headroom and still recovers a wedged
// response instead of waiting for the SDK's outer deadline.
export const XAI_RESPONSE_STREAM_PROGRESS_TIMEOUT_MS = 10 * 60_000;
export const XAI_RESPONSE_SDK_OUTER_TIMEOUT_MS = 35 * 60_000;
export const XAI_IMAGE_REQUEST_TIMEOUT_MS = 5 * 60_000;
export const XAI_VIDEO_START_TIMEOUT_MS = 60_000;
export const XAI_VIDEO_POLL_REQUEST_TIMEOUT_MS = 30_000;
export const XAI_VIDEO_POLL_INTERVAL_MS = 5_000;
export const XAI_VIDEO_GENERATION_TIMEOUT_MS = 5 * 60_000;
export const XAI_VIDEO_DOWNLOAD_TIMEOUT_MS = 2 * 60_000;
