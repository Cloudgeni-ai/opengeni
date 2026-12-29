import { type GitHubAppFetch, githubAppRequest } from "./app-auth";
import type { GitHubAppSigningSettings } from "./app-manifest";
import { GitHubAppApiError, githubErrorMessage } from "./errors";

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
  /** The installation the delivery was for; null when it was for none. */
  installationId?: number | null;
  /** The repository the delivery was about; null when it was about none. */
  repositoryId?: number | null;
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
      installationId: githubNumericId(item.installation_id),
      repositoryId: githubNumericId(item.repository_id),
    });
  }
  return { attempts, nextCursor: nextPageCursor(response.headers.get("link")) };
}

const DECIMAL_ID = /^\d{1,19}$/u;

/** An installation or repository id from GitHub's delivery list (well inside 2^53), or null. */
function githubNumericId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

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
