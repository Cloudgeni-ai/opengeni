import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  APIError,
  getSessionFromCtx,
  requestPasswordReset,
  sendVerificationEmail,
  signUpEmail,
} from "better-auth/api";
import * as z from "zod";

/**
 * Signed-out password reset, verification resend and email sign-up answer
 * without touching the account the address names.
 *
 * These endpoints must not reveal whether an account exists, and their timing
 * did: Better Auth looks the address up and, only for an account, writes a
 * token and calls the email provider before answering (verification pads
 * that to 500 ms, so a provider slower than that showed; password reset has
 * no padding at all). Sign-up did different work for each case: a new address
 * created the account (with Heedeo scoring) and sent its email, an unverified
 * one replaced its password and sent a new link, a verified one sent nothing.
 * Tuning a floor can't close that, because the provider can always be slower.
 *
 * Instead, a signed-out request with a valid body is handed to Better Auth
 * with the address replaced by {@link MANAGED_AUTH_DEFERRED_EMAIL_STAND_IN},
 * which no account can hold. Better Auth still runs everything that does not
 * depend on the account (its per-address rate limit, origin and redirect
 * checks, body validation, the per-email throttle on the real address) and
 * then answers from its own no-account path, so the status, body, headers and
 * time are the same whether or not the account exists and whatever the
 * provider does. Once that answer is a success, the real request is replayed
 * through Better Auth in the background, outside the request, where it looks
 * the account up and sends as before.
 *
 * A sign-up for the stand-in is refused just before the account would be
 * created, which Better Auth answers with its generic "check your email"
 * success; the answer names the real address. Only deployments that require
 * email verification defer sign-up: elsewhere a sign-up signs the person in
 * and an existing address is refused openly.
 *
 * Signed-in verification resends keep running in the request: the person
 * already proved who they are, and they get the coded delivery errors.
 *
 * The replay is in process. A rolling deploy waits for replays in flight
 * (`settleDeferredManagedAuthEmails`); a crash loses the ones running then,
 * which the person sees as an email that never came and can ask for again. A
 * durable queue would instead store addresses for every request, including
 * people who have no account, reset links and sign-up passwords at rest.
 */

export type ManagedAuthDeferredEmailPath =
  | "/request-password-reset"
  | "/send-verification-email"
  | "/sign-up/email";

export type ManagedAuthDeferredEmailRequest = {
  path: ManagedAuthDeferredEmailPath;
  /** The request body as Better Auth's own schema parsed it. */
  body: Record<string, unknown>;
  /** The request headers without cookies or credentials. */
  headers: Headers;
  /** The request's URL (set once the request is answered). */
  url?: string;
  /**
   * Runs the replay inside the request's own contexts it needs (for
   * sign-up, its signup challenge proof and Heedeo request).
   */
  runIn?: <T>(operation: () => Promise<T>) => Promise<T>;
};

type DeferredEmailScope =
  | {
      kind: "request";
      deferred: ManagedAuthDeferredEmailRequest | null;
      /** Refused because too many replays are in flight. */
      busy: ManagedAuthDeferredEmailPath | null;
    }
  | { kind: "replay" };

const scopes = new AsyncLocalStorage<DeferredEmailScope>();

/**
 * The address a deferred request is answered for: under the reserved
 * `.invalid` domain (RFC 2606) and random per process, so no account has it.
 */
export const MANAGED_AUTH_DEFERRED_EMAIL_STAND_IN = `deferred-${randomUUID()}@account-lookup.invalid`;

/**
 * Replays of one endpoint running at once in one process. Past it, a
 * signed-out request to that endpoint is refused with a retryable 503 before
 * any lookup, so the refusal says nothing about the account and no email is
 * lost after a success. Each endpoint has its own, so a burst of sign-ups
 * can't hold up password resets.
 */
export const MANAGED_AUTH_DEFERRED_EMAIL_MAX_IN_FLIGHT = 1_000;

/** Seconds a refused caller is asked to wait before trying again. */
export const MANAGED_AUTH_DEFERRED_EMAIL_BUSY_RETRY_AFTER_SECONDS = 5;

/** The 503 a signed-out request gets while too many replays are in flight. */
export class ManagedAuthDeferredEmailBusyError extends APIError {
  constructor() {
    super(
      "SERVICE_UNAVAILABLE",
      {
        code: "EMAIL_REQUESTS_BUSY",
        message: "Too many email requests are in progress. Please try again shortly.",
      },
      { "Retry-After": String(MANAGED_AUTH_DEFERRED_EMAIL_BUSY_RETRY_AFTER_SECONDS) },
    );
  }
}

export const MANAGED_AUTH_DEFERRED_EMAILS_METRIC = {
  name: "opengeni_managed_auth_deferred_email_requests_total",
  help: "Signed-out password reset, verification email and email sign-up requests completed after the answer, or refused while too many were in flight, by outcome.",
} as const;

export type ManagedAuthDeferredEmailObservability = {
  warn(message: string, attributes?: Record<string, unknown>): void;
  incrementCounter(input: { name: string; help: string; labels?: Record<string, string> }): void;
};

const BODY_SCHEMAS: Record<
  ManagedAuthDeferredEmailPath,
  { safeParse(body: unknown): { success: boolean; data?: unknown } }
> = {
  "/request-password-reset": requestPasswordReset.options.body,
  "/send-verification-email": sendVerificationEmail.options.body,
  "/sign-up/email": signUpEmail().options.body,
};

const ENDPOINT_LABELS: Record<ManagedAuthDeferredEmailPath, string> = {
  "/request-password-reset": "request_password_reset",
  "/send-verification-email": "send_verification_email",
  "/sign-up/email": "sign_up_email",
};

const inFlight = new Set<Promise<void>>();
const inFlightByPath = new Map<ManagedAuthDeferredEmailPath, number>();

// Bound at module load, outside any request: a replay must not inherit the
// request's Better Auth state or sign-up, session and attempt contexts.
const outsideRequest = AsyncResource.bind(<T>(operation: () => T): T => operation());

/** Whether this code runs inside a background replay of a deferred request. */
export function inManagedAuthDeferredEmailReplay(): boolean {
  return scopes.getStore()?.kind === "replay";
}

/** Whether this code runs inside a request answered for the stand-in address. */
export function managedAuthDeferredEmailStandInActive(): boolean {
  const scope = scopes.getStore();
  return scope?.kind === "request" && scope.deferred !== null;
}

/**
 * The address a deferred sign-up was made for, as Better Auth stores it
 * (lower case), while its request is answered for the stand-in; otherwise
 * null.
 */
export function managedAuthDeferredSignUpEmail(): string | null {
  const scope = scopes.getStore();
  if (scope?.kind !== "request" || scope.deferred?.path !== "/sign-up/email") return null;
  const email = scope.deferred.body.email;
  return typeof email === "string" ? email.toLowerCase() : null;
}

/**
 * For Better Auth's before hook. When the request should be deferred, records
 * it and returns the body change that answers it for the stand-in address;
 * otherwise returns undefined and the request runs as before. Only requests
 * that arrived through {@link handleManagedAuthRequest} are deferred. The
 * caller decides whether a sign-up is deferred and calls this for it only
 * after its own refusals.
 */
export async function deferSignedOutManagedAuthEmail(
  ctx: {
    path: string;
    body: unknown;
    headers?: Headers | undefined;
  },
  options: Pick<ManagedAuthDeferredEmailRequest, "runIn"> = {},
): Promise<{ context: { body: Record<string, unknown> } } | undefined> {
  const scope = scopes.getStore();
  if (scope?.kind !== "request" || scope.deferred) return undefined;
  if (
    ctx.path !== "/request-password-reset" &&
    ctx.path !== "/send-verification-email" &&
    ctx.path !== "/sign-up/email"
  ) {
    return undefined;
  }
  const path: ManagedAuthDeferredEmailPath = ctx.path;
  // A body Better Auth would refuse is refused before any lookup, as before.
  const parsed = BODY_SCHEMAS[path].safeParse(ctx.body);
  if (!parsed.success || !parsed.data || typeof parsed.data !== "object") return undefined;
  // Sign-up checks the address in the endpoint, which only sees the stand-in.
  // A reserved `.invalid` address reaches no one, and the user-create hook
  // refuses it as before (only a passkey account's random placeholder has
  // one), so it isn't deferred either.
  if (path === "/sign-up/email") {
    const email = (parsed.data as { email?: unknown }).email;
    if (!z.email().safeParse(email).success) return undefined;
    if (typeof email === "string" && email.trim().toLowerCase().endsWith(".invalid")) {
      return undefined;
    }
  }
  // A signed-in resend stays in the request. Managed auth carries sessions
  // only in the cookie; the session read here is the one the endpoint reuses.
  if (
    path === "/send-verification-email" &&
    ctx.headers?.has("cookie") &&
    (await getSessionFromCtx(ctx as Parameters<typeof getSessionFromCtx>[0]))
  ) {
    return undefined;
  }
  if ((inFlightByPath.get(path) ?? 0) >= MANAGED_AUTH_DEFERRED_EMAIL_MAX_IN_FLIGHT) {
    scope.busy = path;
    throw new ManagedAuthDeferredEmailBusyError();
  }
  // Take the place now, so requests answered meanwhile can't pass the limit;
  // handleManagedAuthRequest gives it back unless the replay starts.
  inFlightByPath.set(path, (inFlightByPath.get(path) ?? 0) + 1);
  const headers = new Headers(ctx.headers);
  headers.delete("cookie");
  headers.delete("authorization");
  scope.deferred = {
    path,
    body: parsed.data as Record<string, unknown>,
    headers,
    ...(options.runIn ? { runIn: options.runIn } : {}),
  };
  return {
    context: {
      body: {
        ...(ctx.body as Record<string, unknown>),
        email: MANAGED_AUTH_DEFERRED_EMAIL_STAND_IN,
      },
    },
  };
}

/**
 * Runs one Better Auth HTTP request. When the before hook deferred it and
 * Better Auth answered with a success, starts the replay of the real request
 * in the background; the answer does not wait for it.
 */
export async function handleManagedAuthRequest(
  request: Request,
  handler: (request: Request) => Promise<Response>,
  replay: (deferred: ManagedAuthDeferredEmailRequest) => Promise<unknown>,
  observability?: ManagedAuthDeferredEmailObservability,
): Promise<Response> {
  const scope: DeferredEmailScope = { kind: "request", deferred: null, busy: null };
  let response: Response;
  try {
    response = await scopes.run(scope, () => handler(request));
  } catch (error) {
    if (scope.deferred) releaseInFlightPlace(scope.deferred.path);
    throw error;
  }
  if (scope.busy) recordDeferredEmail(observability, scope.busy, "refused");
  if (scope.deferred && response.status !== 200) releaseInFlightPlace(scope.deferred.path);
  else if (scope.deferred) {
    scope.deferred.url = request.url;
    // A sign-up is replayed with a request at this URL, as its endpoint and
    // links read the request; the others with headers only.
    startDeferredManagedAuthEmail(
      scope.deferred.path === "/sign-up/email"
        ? scope.deferred
        : withRequestOrigin(scope.deferred, request),
      replay,
      observability,
    );
  }
  return response;
}

/**
 * Replayed with headers only, Better Auth takes the host and scheme of the
 * links it sends from them, where the request also had its own URL. Keep
 * what that URL gave it, so the links stay the same.
 */
function withRequestOrigin(
  deferred: ManagedAuthDeferredEmailRequest,
  request: Request,
): ManagedAuthDeferredEmailRequest {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return deferred;
  }
  if (!deferred.headers.has("host") && url.host) deferred.headers.set("host", url.host);
  if (
    !deferred.headers.has("x-forwarded-proto") &&
    (url.protocol === "http:" || url.protocol === "https:")
  ) {
    deferred.headers.set("x-forwarded-proto", url.protocol.slice(0, -1));
  }
  return deferred;
}

function recordDeferredEmail(
  observability: ManagedAuthDeferredEmailObservability | undefined,
  path: ManagedAuthDeferredEmailPath,
  outcome: "completed" | "failed" | "refused",
  errorClass?: string,
): void {
  const endpoint = ENDPOINT_LABELS[path];
  try {
    observability?.incrementCounter({
      ...MANAGED_AUTH_DEFERRED_EMAILS_METRIC,
      labels: { endpoint, outcome },
    });
    if (outcome === "completed") return;
    const message =
      outcome === "refused"
        ? "Deferred managed auth email request refused: too many in flight"
        : "Deferred managed auth email request failed";
    const attributes = { endpoint, ...(errorClass ? { errorClass } : {}) };
    if (observability) observability.warn(message, attributes);
    else console.warn(message, attributes);
  } catch {
    // Recording never fails a request or a replay.
  }
}

function startDeferredManagedAuthEmail(
  deferred: ManagedAuthDeferredEmailRequest,
  replay: (deferred: ManagedAuthDeferredEmailRequest) => Promise<unknown>,
  observability: ManagedAuthDeferredEmailObservability | undefined,
): void {
  const record = (outcome: "completed" | "failed", errorClass?: string) =>
    recordDeferredEmail(observability, deferred.path, outcome, errorClass);
  // Starts on the next turn of the event loop, after the answer is handed
  // back, and outside the request's async context.
  const task: Promise<void> = new Promise<void>((resolve) => setImmediate(resolve))
    .then(() =>
      outsideRequest(() =>
        scopes.run({ kind: "replay" }, async () => {
          try {
            await (deferred.runIn ?? ((operation) => operation()))(() => replay(deferred));
            record("completed");
          } catch (error) {
            // Name the class only: a message may hold the address. The
            // transport has already logged any provider answer.
            record("failed", replayErrorClass(error));
          }
        }),
      ),
    )
    .finally(() => {
      inFlight.delete(task);
      releaseInFlightPlace(deferred.path);
    });
  inFlight.add(task);
}

/** Gives back the place a deferred request took when it was deferred. */
function releaseInFlightPlace(path: ManagedAuthDeferredEmailPath): void {
  inFlightByPath.set(path, Math.max(0, (inFlightByPath.get(path) ?? 0) - 1));
}

function replayErrorClass(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  // Better Auth's APIError names its HTTP status (for example
  // INTERNAL_SERVER_ERROR); its message and body are never logged.
  const status = (error as { status?: unknown }).status;
  return typeof status === "string" && /^[A-Z_]{1,64}$/u.test(status) ? status : error.name;
}

/**
 * Waits for deferred replays in flight, including any started meanwhile, for
 * at most `timeoutMs`. Shutdown calls it after the HTTP drain and before the
 * database pools close.
 */
export async function settleDeferredManagedAuthEmails(timeoutMs?: number): Promise<void> {
  const settled = (async () => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  })();
  if (timeoutMs === undefined) return settled;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    settled,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(0, timeoutMs));
    }),
  ]);
  clearTimeout(timer);
}

/** Replays in flight in this process (tests and diagnostics). */
export function deferredManagedAuthEmailsInFlight(): number {
  return inFlight.size;
}
