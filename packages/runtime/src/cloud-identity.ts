/**
 * Token exchanges for workspace cloud identities: an Opengeni-signed
 * workspace token (a JWT from the organization's identity issuer) becomes a
 * short-lived cloud access token. Azure redeems it as a federated client
 * assertion for an Entra app registration or managed identity; GCP redeems
 * it at Security Token Service for a workload identity pool, then optionally
 * impersonates a service account. AWS uses AssumeRoleWithWebIdentity in
 * aws-sts.ts. No long-lived key is involved.
 */

export const CLOUD_IDENTITY_EXCHANGE_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_DETAIL_CHARS = 600;

export const AZURE_FEDERATION_AUDIENCE = "api://AzureADTokenExchange";
export const AZURE_MANAGEMENT_SCOPE = "https://management.azure.com/.default";
export const AZURE_KEY_VAULT_SCOPE = "https://vault.azure.net/.default";
export const GCP_CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";
export const GCP_STS_TOKEN_URL = "https://sts.googleapis.com/v1/token";

/**
 * Why an exchange failed: `network` (unreachable or no answer in time) or
 * `refused` (the cloud answered with an error; `code` and `detail` are its
 * own words, bounded and free of token material).
 */
export class CloudIdentityExchangeError extends Error {
  constructor(
    readonly cloud: "azure" | "gcp",
    readonly kind: "network" | "refused",
    readonly details: { status?: number; code?: string; detail?: string; step?: string } = {},
    options?: { cause?: unknown },
  ) {
    super(
      kind === "network"
        ? `${cloud} token exchange could not reach the cloud`
        : `${cloud} refused the token exchange (${details.code ?? `HTTP ${details.status}`})`,
      options,
    );
    this.name = "CloudIdentityExchangeError";
  }
}

export type CloudAccessToken = { accessToken: string; expiresAt: Date };

type ExchangeTransport = {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  now?: () => number;
};

async function boundedJson(response: Response): Promise<Record<string, unknown>> {
  const raw = await (async () => {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < MAX_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    await reader.cancel().catch(() => undefined);
    return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BYTES));
  })();
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Cloud error text without tokens or trace noise, at a bounded length. */
function detail(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const firstLine = value.split(/\r?\n/u)[0]!;
  // Entra appends "Trace ID: … Correlation ID: … Timestamp: …".
  const trimmed = firstLine.replace(/\s*Trace ID:.*$/u, "").trim();
  return trimmed.slice(0, MAX_DETAIL_CHARS) || undefined;
}

async function post(
  cloud: "azure" | "gcp",
  step: string,
  url: string,
  init: { headers: Record<string, string>; body: string },
  transport: ExchangeTransport,
): Promise<{ status: number; ok: boolean; json: Record<string, unknown> }> {
  try {
    const response = await (transport.fetch ?? globalThis.fetch)(url, {
      method: "POST",
      headers: { accept: "application/json", ...init.headers },
      body: init.body,
      redirect: "manual",
      signal: AbortSignal.timeout(transport.timeoutMs ?? CLOUD_IDENTITY_EXCHANGE_TIMEOUT_MS),
    });
    return { status: response.status, ok: response.ok, json: await boundedJson(response) };
  } catch (error) {
    throw new CloudIdentityExchangeError(cloud, "network", { step }, { cause: error });
  }
}

function expiry(now: number, seconds: unknown): Date {
  const lifetime = typeof seconds === "number" ? seconds : Number(seconds);
  return new Date(now + (Number.isFinite(lifetime) && lifetime > 0 ? lifetime : 3600) * 1000);
}

/** An Entra tenant id or verified domain; never anything that changes the URL. */
export function isAzureTenant(value: string): boolean {
  return (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value) ||
    /^(?=.{1,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(value)
  );
}

/**
 * Entra client credentials with a federated assertion (workload identity
 * federation): the app registration or user-assigned managed identity
 * trusts Opengeni's issuer for this workspace's subject.
 */
export async function azureFederatedAccessToken(
  input: {
    tenantId: string;
    clientId: string;
    assertion: string;
    scope: string;
    authorityHost?: string;
  },
  transport: ExchangeTransport = {},
): Promise<CloudAccessToken> {
  if (!isAzureTenant(input.tenantId)) {
    throw new CloudIdentityExchangeError("azure", "refused", {
      code: "invalid_tenant",
      detail: "The tenant ID is not an Entra tenant ID or domain.",
    });
  }
  const authority = (input.authorityHost ?? "https://login.microsoftonline.com/").replace(
    /\/?$/u,
    "/",
  );
  const { status, ok, json } = await post(
    "azure",
    "token",
    `${authority}${encodeURIComponent(input.tenantId)}/oauth2/v2.0/token`,
    {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: input.clientId,
        scope: input.scope,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: input.assertion,
      }).toString(),
    },
    transport,
  );
  const accessToken = text(json.access_token);
  if (!ok || !accessToken) {
    const description = text(json.error_description);
    const said = detail(description);
    throw new CloudIdentityExchangeError("azure", "refused", {
      status,
      step: "token",
      code: /^(AADSTS\d+)/u.exec(description ?? "")?.[1] ?? text(json.error) ?? `HTTP ${status}`,
      ...(said ? { detail: said } : {}),
    });
  }
  return { accessToken, expiresAt: expiry((transport.now ?? Date.now)(), json.expires_in) };
}

/**
 * Whether an Azure Resource Manager token can read a subscription, as
 * `az account set` needs. Throws a `refused` error with step `subscription`
 * when it can't (missing, mistyped or without a role assignment).
 */
export async function azureSubscriptionReadable(
  input: { accessToken: string; subscriptionId: string; resourceManagerHost?: string },
  transport: ExchangeTransport = {},
): Promise<void> {
  const host = (input.resourceManagerHost ?? "https://management.azure.com/").replace(/\/?$/u, "/");
  let response: Response;
  try {
    response = await (transport.fetch ?? globalThis.fetch)(
      `${host}subscriptions/${encodeURIComponent(input.subscriptionId)}?api-version=2022-12-01`,
      {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${input.accessToken}` },
        redirect: "manual",
        signal: AbortSignal.timeout(transport.timeoutMs ?? CLOUD_IDENTITY_EXCHANGE_TIMEOUT_MS),
      },
    );
  } catch (error) {
    throw new CloudIdentityExchangeError(
      "azure",
      "network",
      { step: "subscription" },
      { cause: error },
    );
  }
  const json = await boundedJson(response);
  if (response.ok) return;
  const error = json.error && typeof json.error === "object" ? json.error : {};
  const said = detail(text((error as Record<string, unknown>).message));
  throw new CloudIdentityExchangeError("azure", "refused", {
    status: response.status,
    step: "subscription",
    code: text((error as Record<string, unknown>).code) ?? `HTTP ${response.status}`,
    ...(said ? { detail: said } : {}),
  });
}

/** `projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`. */
export const GCP_WORKLOAD_IDENTITY_PROVIDER =
  /^projects\/\d{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/u;

/** The audience Opengeni's token names for a GCP workload identity provider. */
export function gcpWorkloadIdentityAudience(provider: string): string {
  return `//iam.googleapis.com/${provider}`;
}

function gcpError(json: Record<string, unknown>): { code?: string; detail?: string } {
  const nested =
    json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : null;
  const code = nested ? text(nested.status) : text(json.error);
  const said = detail(nested ? text(nested.message) : text(json.error_description));
  return { ...(code ? { code } : {}), ...(said ? { detail: said } : {}) };
}

/**
 * GCP workload identity federation: Security Token Service exchanges the
 * Opengeni token for a federated token; with a service account, IAM
 * Credentials then issues that account's access token.
 */
export async function gcpFederatedAccessToken(
  input: {
    workloadIdentityProvider: string;
    subjectToken: string;
    serviceAccountEmail?: string | null;
    scope?: string;
    lifetimeSeconds?: number;
  },
  transport: ExchangeTransport = {},
): Promise<CloudAccessToken> {
  const scope = input.scope ?? GCP_CLOUD_PLATFORM_SCOPE;
  const sts = await post(
    "gcp",
    "sts",
    GCP_STS_TOKEN_URL,
    {
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
        audience: gcpWorkloadIdentityAudience(input.workloadIdentityProvider),
        scope,
        requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
        subjectToken: input.subjectToken,
        subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
      }),
    },
    transport,
  );
  const federated = text(sts.json.access_token);
  if (!sts.ok || !federated) {
    throw new CloudIdentityExchangeError("gcp", "refused", {
      status: sts.status,
      step: "sts",
      ...gcpError(sts.json),
    });
  }
  const now = (transport.now ?? Date.now)();
  if (!input.serviceAccountEmail) {
    return { accessToken: federated, expiresAt: expiry(now, sts.json.expires_in) };
  }
  const impersonated = await post(
    "gcp",
    "impersonation",
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(input.serviceAccountEmail)}:generateAccessToken`,
    {
      headers: { "content-type": "application/json", authorization: `Bearer ${federated}` },
      body: JSON.stringify({
        scope: [scope],
        lifetime: `${input.lifetimeSeconds ?? 3600}s`,
      }),
    },
    transport,
  );
  const accessToken = text(impersonated.json.accessToken);
  const expireTime = text(impersonated.json.expireTime);
  if (!impersonated.ok || !accessToken) {
    throw new CloudIdentityExchangeError("gcp", "refused", {
      status: impersonated.status,
      step: "impersonation",
      ...gcpError(impersonated.json),
    });
  }
  const expiresAt = expireTime ? new Date(expireTime) : expiry(now, 3600);
  return {
    accessToken,
    expiresAt: Number.isFinite(expiresAt.getTime()) ? expiresAt : expiry(now, 3600),
  };
}
