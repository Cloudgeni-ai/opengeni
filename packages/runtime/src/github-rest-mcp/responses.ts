import type { GitHubRestResolvedAuthority } from "./authority";

export type GitHubProviderResult = {
  payload: unknown;
  actor: GitHubRestResolvedAuthority["actor"];
  requestId: string | null;
  rateLimit: ReturnType<typeof projectRateLimit>;
};

export function headersRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  return Object.fromEntries(new Headers(headers).entries());
}

export function safeIdentity(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/gu, "_").slice(0, 128) || "github";
}

export function safeHeader(value: string | null, max: number): string | null {
  return value && value.length <= max && /^[\x20-\x7e]+$/u.test(value) ? value : null;
}

export function projectRateLimit(headers: Headers) {
  return {
    limit: safeRateInteger(headers.get("x-ratelimit-limit")),
    remaining: safeRateInteger(headers.get("x-ratelimit-remaining")),
    used: safeRateInteger(headers.get("x-ratelimit-used")),
    resetAt: rateReset(headers.get("x-ratelimit-reset")),
    resource: safeHeader(headers.get("x-ratelimit-resource"), 64),
  };
}

function safeRateInteger(value: string | null): number | null {
  if (!value || !/^\d{1,12}$/u.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function rateReset(value: string | null): string | null {
  const seconds = safeRateInteger(value);
  if (seconds === null) return null;
  const date = new Date(seconds * 1_000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function resultEnvelope(
  data: unknown,
  result: Pick<GitHubProviderResult, "actor" | "requestId" | "rateLimit">,
) {
  return {
    data,
    attribution: result.actor,
    provider: { requestId: result.requestId, rateLimit: result.rateLimit },
  };
}

export function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function optionalQuery(name: string, value: string | undefined): Record<string, string> {
  return value === undefined ? {} : { [name]: value };
}

export function outputInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

export function optionalOutputString(value: unknown, max = 8_192): string | null {
  return typeof value === "string" ? value.slice(0, max) : null;
}
