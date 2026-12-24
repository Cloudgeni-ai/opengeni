import {
  pinnedFetch,
  readResponseJsonBounded,
  readResponseTextBounded,
  validateHttpUrl,
} from "@opengeni/network";

import {
  XAI_PUBLIC_API_BASE_URL,
  XAI_CLIENT_MODE,
  XAI_VIDEO_POLL_REQUEST_TIMEOUT_MS,
  XAI_VIDEO_START_TIMEOUT_MS,
} from "./constants";
import { sendWithXaiClientVersion } from "./client-version-request";
import { XaiSubscriptionClientOutdatedError, XaiSubscriptionError } from "./errors";
import type { XaiFetchLike } from "./fetch";
import type { XaiSubscriptionTokenSnapshot } from "./request-context";

const XAI_VIDEO_ERROR_MAX_BYTES = 64 * 1024;

const defaultVideoFetch: XaiFetchLike = async (input, init) =>
  await pinnedFetch(
    input,
    init,
    {
      environment: "production",
      integrationsAllowPrivateNetworkTargets: false,
    },
    { label: "xAI video generation", requireHttpsOutsideLocalTest: true },
  );

export type XaiVideoStatus =
  | Readonly<{ status: "pending" }>
  | Readonly<{ status: "completed"; outputUrl: string; mediaType: "video/mp4" }>
  | Readonly<{ status: "error"; publicReason: string }>;

/** One-shot durable start. The caller owns replay/idempotency policy. */
export async function startXaiSubscriptionVideoWithBody(input: {
  body: Record<string, unknown>;
  getToken: () => Promise<XaiSubscriptionTokenSnapshot>;
  refresh: () => Promise<XaiSubscriptionTokenSnapshot>;
  sessionId?: string;
  signal?: AbortSignal;
  fetch?: XaiFetchLike;
  baseUrl?: string;
}): Promise<{ providerJobId: string }> {
  const fetchImpl = input.fetch ?? defaultVideoFetch;
  const baseUrl = (input.baseUrl ?? XAI_PUBLIC_API_BASE_URL).replace(/\/+$/, "");
  const request = async (token: XaiSubscriptionTokenSnapshot) =>
    await sendWithXaiClientVersion(
      async (clientVersion) =>
        await fetchWithDeadline(
          fetchImpl,
          `${baseUrl}/videos/generations`,
          {
            method: "POST",
            redirect: "error",
            headers: publicVideoHeaders(token, input.sessionId, true, clientVersion),
            body: JSON.stringify(input.body),
            ...(input.signal ? { signal: input.signal } : {}),
          },
          XAI_VIDEO_START_TIMEOUT_MS,
          input.signal ?? AbortSignal.timeout(XAI_VIDEO_START_TIMEOUT_MS),
        ),
    );
  let response = await request(await input.getToken());
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    response = await request(await input.refresh());
  }
  if (!response.ok)
    throw await providerError("start", response, input.signal ?? new AbortController().signal);
  const body = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    1024 * 1024,
    "xAI video start",
    input.signal ? { signal: input.signal } : {},
  );
  if (typeof body.request_id !== "string" || !body.request_id.trim()) {
    throw new XaiSubscriptionError("invalid_response", "xAI video start response is malformed");
  }
  return { providerJobId: body.request_id };
}

export async function getXaiSubscriptionVideoStatus(input: {
  providerJobId: string;
  getToken: () => Promise<XaiSubscriptionTokenSnapshot>;
  refresh: () => Promise<XaiSubscriptionTokenSnapshot>;
  sessionId?: string;
  signal?: AbortSignal;
  fetch?: XaiFetchLike;
  baseUrl?: string;
}): Promise<XaiVideoStatus> {
  if (!input.providerJobId.trim() || input.providerJobId.length > 1024) {
    throw new Error("xAI video job identity is invalid");
  }
  const fetchImpl = input.fetch ?? defaultVideoFetch;
  const baseUrl = (input.baseUrl ?? XAI_PUBLIC_API_BASE_URL).replace(/\/+$/, "");
  const request = async (token: XaiSubscriptionTokenSnapshot) =>
    await sendWithXaiClientVersion(
      async (clientVersion) =>
        await fetchWithDeadline(
          fetchImpl,
          `${baseUrl}/videos/${encodeURIComponent(input.providerJobId)}`,
          {
            method: "GET",
            redirect: "error",
            headers: publicVideoHeaders(token, input.sessionId, false, clientVersion),
            ...(input.signal ? { signal: input.signal } : {}),
          },
          XAI_VIDEO_POLL_REQUEST_TIMEOUT_MS,
          input.signal ?? AbortSignal.timeout(XAI_VIDEO_POLL_REQUEST_TIMEOUT_MS),
        ),
    );
  let response = await request(await input.getToken());
  if (response.status === 401) {
    await response.body?.cancel().catch(() => undefined);
    response = await request(await input.refresh());
  }
  if (!response.ok && response.status !== 202) {
    throw await providerError("poll", response, input.signal ?? new AbortController().signal);
  }
  const body = await readResponseJsonBounded<Record<string, unknown>>(
    response,
    1024 * 1024,
    "xAI video poll",
    input.signal ? { signal: input.signal } : {},
  );
  if (body.status === "pending" || body.status === "queued" || body.status === "running") {
    return { status: "pending" };
  }
  if (body.status === "failed" || body.status === "expired") {
    return {
      status: "error",
      publicReason: `xAI video generation ${body.status}`,
    };
  }
  const video =
    body.video && typeof body.video === "object" && !Array.isArray(body.video)
      ? (body.video as Record<string, unknown>)
      : null;
  if (body.status !== "done" || typeof video?.url !== "string") {
    throw new XaiSubscriptionError("invalid_response", "xAI video poll response is malformed");
  }
  return {
    status: "completed",
    outputUrl: validateMediaUrl(video.url),
    mediaType: "video/mp4",
  };
}

function publicVideoHeaders(
  token: XaiSubscriptionTokenSnapshot,
  sessionId: string | undefined,
  json: boolean,
  clientVersion: string,
): Headers {
  return new Headers({
    accept: "application/json",
    authorization: `Bearer ${token.accessToken}`,
    "user-agent": `opengeni/${clientVersion}`,
    "x-grok-client-version": clientVersion,
    "x-grok-client-identifier": "opengeni",
    "x-grok-client-mode": XAI_CLIENT_MODE,
    ...(sessionId ? { "x-grok-session-id": sessionId } : {}),
    ...(json ? { "content-type": "application/json" } : {}),
  });
}

async function fetchWithDeadline(
  fetchImpl: XaiFetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  outerSignal: AbortSignal,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return await fetchImpl(url, {
    ...init,
    signal: AbortSignal.any([outerSignal, timeout]),
  });
}

async function providerError(
  phase: string,
  response: Response,
  signal: AbortSignal,
): Promise<XaiSubscriptionError> {
  const detail = await readResponseTextBounded(
    response,
    XAI_VIDEO_ERROR_MAX_BYTES,
    `xAI video ${phase} error`,
    { signal },
  ).catch(() => "");
  const outdated = XaiSubscriptionClientOutdatedError.fromText(detail, response.status);
  if (outdated) return outdated;
  return new XaiSubscriptionError(
    "provider_rejected",
    `xAI video ${phase} failed (${response.status})${detail ? `: ${detail.replace(/\s+/g, " ").trim().slice(0, 1_000)}` : ""}`,
    response.status,
  );
}

function validateMediaUrl(value: string): string {
  try {
    return validateHttpUrl(value, { label: "xAI media" });
  } catch {
    throw new XaiSubscriptionError("invalid_response", "xAI returned an invalid media URL");
  }
}
