import { type AccessContext, OpenGeniApiError } from "@opengeni/sdk";
import type { BrowserContext, Page } from "playwright";
import { parseCookieHeader } from "./args";
import { OBSERVABILITY_PROBE_PERMISSIONS, WORKBENCH_CANARY_PERMISSIONS } from "./constants";

// Bounded retry for idempotent API calls on a response the API explicitly
// marks retryable. Reads retry any retryable 503. A POST retries only when it
// carries an idempotency key or client event id and the API reports
// DATABASE_UNAVAILABLE. Its outcome is unknown (the commit may have happened),
// so the replay relies on the server deduplicating by that key: createSession
// replays by idempotencyKey and sendMessage by clientEventId.
export async function retryableIdempotentAcceptanceFetch(
  input: any,
  init?: any,
  retry: { attempts?: number; delayMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<Response> {
  const attempts = retry.attempts ?? 4;
  const delayMs = retry.delayMs ?? 1_000;
  const fetchImpl = retry.fetchImpl ?? fetch;
  const method = String(
    init?.method ??
      (typeof input === "object" && input && "method" in input ? input.method : "GET"),
  ).toUpperCase();
  let keyed = false;
  if (method === "POST" && typeof init?.body === "string") {
    try {
      const parsed = JSON.parse(init.body);
      keyed =
        typeof parsed?.idempotencyKey === "string" || typeof parsed?.clientEventId === "string";
    } catch {
      keyed = false;
    }
  }
  const safe = method === "GET" || method === "HEAD";
  for (let attempt = 1; ; attempt += 1) {
    const response = await fetchImpl(input, init);
    if ((!safe && !keyed) || response.status !== 503 || attempt >= attempts) return response;
    let error: any = null;
    try {
      error = ((await response.clone().json()) as any)?.error ?? null;
    } catch {
      error = null;
    }
    const retryable =
      error?.retryable === true && (safe || error?.details?.code === "DATABASE_UNAVAILABLE");
    if (!retryable) return response;
    await response.body?.cancel().catch(() => undefined);
    console.warn(
      "Retrying idempotent " +
        method +
        " after a retryable 503 (" +
        String(error?.details?.code ?? error?.code ?? "unknown") +
        "), attempt " +
        attempt +
        " of " +
        attempts,
    );
    await new Promise((wake) => setTimeout(wake, delayMs * 2 ** (attempt - 1)));
  }
}

export function selectWorkspace(
  requested: string | undefined,
  cookie: AccessContext,
  token: AccessContext,
): string {
  const cookieIds = new Set(cookie.workspaceGrants.map((grant) => grant.workspaceId));
  const tokenIds = new Set(token.workspaceGrants.map((grant) => grant.workspaceId));
  const workspaceId = requested ?? cookie.defaultWorkspaceId ?? undefined;
  if (!workspaceId || !cookieIds.has(workspaceId) || !tokenIds.has(workspaceId)) {
    throw new Error("cookie and bearer principals do not share the requested canary workspace");
  }
  const cookieAccount = cookie.workspaceGrants.find((grant) => grant.workspaceId === workspaceId);
  const tokenAccount = token.workspaceGrants.find((grant) => grant.workspaceId === workspaceId);
  if (!cookieAccount || cookieAccount.accountId !== tokenAccount?.accountId) {
    throw new Error("cookie and bearer principals resolve to different accounts");
  }
  return workspaceId;
}

export function assertAcceptancePrincipalScopes(
  cookieAccess: AccessContext,
  tokenAccess: AccessContext,
  workspaceId: string,
): void {
  assertWorkspacePermissions(
    cookieAccess,
    workspaceId,
    WORKBENCH_CANARY_PERMISSIONS,
    "workbench canary",
  );
  assertWorkspacePermissions(
    tokenAccess,
    workspaceId,
    OBSERVABILITY_PROBE_PERMISSIONS,
    "observability probe",
  );
}

function assertWorkspacePermissions(
  context: AccessContext,
  workspaceId: string,
  requiredPermissions: readonly string[],
  principalLabel: string,
): void {
  const grant = context.workspaceGrants.find((candidate) => candidate.workspaceId === workspaceId);
  if (!grant) throw new Error(`acceptance ${principalLabel} has no workspace grant`);
  const missing = requiredPermissions.filter(
    (permission) => !grant.permissions.includes(permission),
  );
  if (missing.length > 0) {
    throw new Error(`acceptance ${principalLabel} lacks: ${missing.join(", ")}`);
  }
}

/** The session control route, the one the hosted composer's Stop and Pause call. */
export function sessionControlPath(workspaceId: string, sessionId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/control`;
}

export function sessionControlUrl(apiUrl: string, workspaceId: string, sessionId: string): string {
  return new URL(sessionControlPath(workspaceId, sessionId), apiUrl).toString();
}

/**
 * The headers the hosted app's own API mutations carry that a request made
 * outside its UI must repeat: the API contract revision (a browser mutation
 * without it is refused as API_CONTRACT_CHANGED) and, when the page has one,
 * the account (actor) epoch it was admitted under.
 */
export const APP_MUTATION_HEADER_NAMES = [
  "x-opengeni-api-contract",
  "x-opengeni-actor-epoch",
] as const;

/** Those headers from one of the app's requests, or null without a contract claim. */
export function appMutationHeadersFrom(
  headers: Readonly<Record<string, string>>,
): Record<string, string> | null {
  const lower = new Map(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const picked: Record<string, string> = {};
  for (const name of APP_MUTATION_HEADER_NAMES) {
    const value = lower.get(name);
    if (value) picked[name] = value;
  }
  return picked["x-opengeni-api-contract"] ? picked : null;
}

/** Whether a request is one of the app's own state changes on the Opengeni API. */
export function isAppApiMutation(method: string, url: string, apiUrl: string): boolean {
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method.toUpperCase())) return false;
  try {
    const target = new URL(url);
    return target.origin === new URL(apiUrl).origin && target.pathname.startsWith("/v1/");
  } catch {
    return false;
  }
}

/**
 * Follows the page's own successful API mutations and returns a reader for
 * the headers the latest one carried.
 */
export function recordAppMutationHeaders(
  page: Page,
  apiUrl: string,
): () => Record<string, string> | null {
  let latest: Record<string, string> | null = null;
  page.on("response", (response) => {
    const request = response.request();
    if (!response.ok() || !isAppApiMutation(request.method(), request.url(), apiUrl)) return;
    void request
      .allHeaders()
      .then((headers) => {
        const picked = appMutationHeadersFrom(headers);
        if (picked) latest = picked;
      })
      .catch(() => undefined);
  });
  return () => latest;
}

export async function expectApiRejection(
  operation: () => Promise<unknown>,
  status: number,
  label: string,
): Promise<void> {
  try {
    await operation();
  } catch (error) {
    if (error instanceof OpenGeniApiError && error.status === status) return;
    throw new Error(`${label} failed unexpectedly: ${String(error)}`, {
      cause: error,
    });
  }
  throw new Error(`${label} unexpectedly succeeded`);
}

export async function installManagedCookies(
  context: BrowserContext,
  header: string,
  webUrl: string,
  apiUrl: string,
): Promise<void> {
  const cookies = parseCookieHeader(header);
  const origins = [...new Set([new URL(webUrl).origin, new URL(apiUrl).origin])];
  await context.addCookies(
    origins.flatMap((url) =>
      cookies.map((cookie) => ({
        ...cookie,
        url,
        secure: true,
        httpOnly: true,
        sameSite: "Lax" as const,
      })),
    ),
  );
}
