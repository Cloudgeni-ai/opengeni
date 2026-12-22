import type { McpServerConnectionRef } from "@opengeni/config";
import type { McpConnectionResourceScope } from "@opengeni/contracts";
import {
  BUSINESS_CENTRAL_API_ROOT,
  FINANCE_OPERATIONS_DATA_PATH,
  FINANCE_OPERATIONS_METADATA_PATH,
  businessCentralApiBase,
  dataverseWebApiBase,
  financeOperationsOrigin,
} from "@opengeni/contracts/microsoft-dynamics";
import { isSlackPrivateFileUrl } from "@opengeni/contracts/slack-rest-mcp";
import { OFFICIAL_GMAIL_REST_HOST } from "./types";

/**
 * The Gmail bridge reuses the exact OAuth grant created for the official
 * hosted Gmail MCP resource, executing every tool against Gmail's REST API
 * instead of Google's Developer Preview MCP endpoint. Keep this exception
 * narrower than ordinary provider-domain binding: HTTPS only, Google's
 * canonical Gmail API host, and the authenticated `users/me` path.
 */
export function isOfficialGmailRestDestination(
  destinationUrl: string,
  ref: McpServerConnectionRef,
): boolean {
  if (
    ref.providerDomain.toLowerCase() !== "gmailmcp.googleapis.com" ||
    ref.kind !== "oauth2" ||
    ref.subjectScope !== "subject"
  ) {
    return false;
  }
  const destination = new URL(destinationUrl);
  return (
    destination.protocol === "https:" &&
    destination.hostname.toLowerCase() === OFFICIAL_GMAIL_REST_HOST &&
    (destination.pathname === "/gmail/v1/users/me" ||
      destination.pathname.startsWith("/gmail/v1/users/me/"))
  );
}

/** The reviewed Drive extensions share one personal MCP grant and exact Google API routes. */
export function isOfficialDriveRestDestination(
  destinationUrl: string,
  ref: McpServerConnectionRef,
): boolean {
  if (
    ref.providerDomain !== "drivemcp.googleapis.com" ||
    ref.kind !== "oauth2" ||
    ref.subjectScope !== "subject"
  )
    return false;
  const url = new URL(destinationUrl);
  return (
    url.origin === "https://www.googleapis.com" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    (/^\/drive\/v3\/(?:files\/[a-zA-Z0-9_-]+(?:\/permissions(?:\/[a-zA-Z0-9_-]+)?)?|changes(?:\/startPageToken)?)$/u.test(
      url.pathname,
    ) ||
      /^\/upload\/drive\/v3\/files\/[a-zA-Z0-9_-]+$/u.test(url.pathname))
  );
}

/**
 * The Google Calendar bridge reuses the personal grant created for the hosted
 * Calendar MCP identity and executes every tool against Calendar's REST API.
 * Like Gmail, this exception is narrower than provider-domain binding: HTTPS,
 * Google's API origin and only the calendar-list, event and free/busy routes.
 */
export function isOfficialGoogleCalendarRestDestination(
  destinationUrl: string,
  ref: McpServerConnectionRef,
): boolean {
  if (
    ref.providerDomain.toLowerCase() !== "calendarmcp.googleapis.com" ||
    ref.kind !== "oauth2" ||
    ref.subjectScope !== "subject"
  )
    return false;
  const url = new URL(destinationUrl);
  return (
    url.origin === "https://www.googleapis.com" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    /^\/calendar\/v3\/(?:users\/me\/calendarList(?:\/[^/]+)?|calendars\/[^/]+\/events(?:\/[^/]+)?|freeBusy)$/u.test(
      url.pathname,
    )
  );
}

/**
 * Adapts the public embedding credential port to the runtime's connection
 * resolver contract. Scope echoes are checked before credential headers can
 * reach a request; the returned object is a fresh copy so a host cannot mutate
 * headers after resolution.
 */

export function copySelectedResources(
  resources: McpConnectionResourceScope[],
): McpConnectionResourceScope[] {
  if (resources.length === 0 || resources.length > 256) {
    throw new Error("connection credential returned an invalid selected resource count");
  }
  const seen = new Set<string>();
  return resources.map((resource) => {
    if (
      resource.kind !== "repository" ||
      typeof resource.id !== "string" ||
      resource.id.length === 0 ||
      resource.id.length > 512
    ) {
      throw new Error("connection credential returned an invalid selected resource");
    }
    const key = `${resource.kind}\0${resource.id}`;
    if (seen.has(key)) {
      throw new Error("connection credential returned duplicate selected resources");
    }
    seen.add(key);
    return { kind: resource.kind, id: resource.id };
  });
}

/**
 * The Business Central bridge runs a Business Central connection's tools
 * against the Business Central API. Every environment is the same Entra
 * resource on one host, so a person's grant reaches each environment they
 * connect, whichever of their Business Central connections is current.
 */
export function isBusinessCentralApiDestination(
  destinationUrl: string,
  binding: string,
  ref: McpServerConnectionRef,
): boolean {
  if (!businessCentralApiBase(binding) || ref.kind !== "oauth2") return false;
  const url = new URL(destinationUrl);
  const root = new URL(BUSINESS_CENTRAL_API_ROOT);
  return (
    url.origin === root.origin &&
    ref.providerDomain.toLowerCase() === root.hostname &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.pathname.startsWith(root.pathname) &&
    // The URL parser resolves literal dot segments; refuse encoded separators and
    // dots that a server could decode into a path outside the API root.
    !/%(?:2f|5c|2e)/iu.test(url.pathname)
  );
}

/**
 * The Dataverse bridge runs a Dataverse MCP connection's tools against the same
 * environment's Web API: same origin as the bound MCP endpoint, under the Web
 * API root only.
 */
export function isDataverseWebApiDestination(
  destinationUrl: string,
  binding: string,
  ref: McpServerConnectionRef,
): boolean {
  const base = dataverseWebApiBase(binding);
  if (!base || ref.kind !== "oauth2") return false;
  const url = new URL(destinationUrl);
  const root = new URL(base);
  return (
    url.origin === root.origin &&
    ref.providerDomain.toLowerCase() === root.hostname &&
    !url.username &&
    !url.password &&
    !url.hash &&
    url.pathname.startsWith(root.pathname) &&
    // The URL parser resolves literal dot segments; refuse encoded separators and
    // dots that a server could decode into a path outside the Web API root.
    !/%(?:2f|5c|2e)/iu.test(url.pathname)
  );
}

/**
 * The Finance and Operations bridge runs a Finance and Operations MCP
 * connection's tools against the same environment's OData data entities and
 * metadata service: same origin as the bound MCP endpoint, under those roots
 * only.
 */
export function isFinanceOperationsDataDestination(
  destinationUrl: string,
  binding: string,
  ref: McpServerConnectionRef,
): boolean {
  const origin = financeOperationsOrigin(binding);
  if (!origin || ref.kind !== "oauth2") return false;
  const url = new URL(destinationUrl);
  // Destinations arrive canonicalized without a trailing slash, so a root
  // itself (`/data/`) reads as `/data`.
  const under = (root: string) =>
    url.pathname === root.replace(/\/$/u, "") || url.pathname.startsWith(root);
  return (
    url.origin === origin &&
    ref.providerDomain.toLowerCase() === url.hostname &&
    !url.username &&
    !url.password &&
    !url.hash &&
    // Encoded separators or dots could climb out of the root on the server.
    !/%(?:2f|5c|2e)/iu.test(url.pathname) &&
    (under(FINANCE_OPERATIONS_DATA_PATH) || under(FINANCE_OPERATIONS_METADATA_PATH))
  );
}

/** Only the reviewed Slack bridge methods may reuse the hosted resource grant. */
export function isOfficialSlackRestDestination(
  destinationUrl: string,
  ref: McpServerConnectionRef,
): boolean {
  if (
    ref.providerDomain.toLowerCase() !== "slack.com" ||
    ref.kind !== "oauth2" ||
    (ref.subjectScope !== undefined &&
      ref.subjectScope !== "subject" &&
      ref.subjectScope !== "workspace")
  )
    return false;
  const url = new URL(destinationUrl);
  // Private file bytes for files.info results are a separate reviewed host.
  if (isSlackPrivateFileUrl(url)) return true;
  return (
    url.origin === "https://slack.com" &&
    !url.username &&
    !url.password &&
    [
      "auth.test",
      "conversations.list",
      "conversations.info",
      "conversations.members",
      "users.list",
      "users.info",
      "conversations.history",
      "conversations.replies",
      "files.info",
      "conversations.open",
      "chat.postMessage",
    ].some((method) => url.pathname === `/api/${method}`)
  );
}

export function destinationHostMatchesProvider(
  destinationUrl: string,
  providerDomain: string,
): boolean {
  const destinationHost = new URL(destinationUrl).hostname.toLowerCase();
  const provider = providerDomain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
  return (
    Boolean(provider) && (destinationHost === provider || destinationHost.endsWith(`.${provider}`))
  );
}

export function canonicalHttpUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    url.hostname = url.hostname.toLowerCase();
    if (
      (url.protocol === "https:" && url.port === "443") ||
      (url.protocol === "http:" && url.port === "80")
    ) {
      url.port = "";
    }
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString();
  } catch {
    return null;
  }
}

export function canonicalResource(value: string): string {
  return canonicalHttpUrl(value) ?? value.trim();
}

/**
 * Under Nango, Drive reads cannot use Google's hosted Drive MCP server, so the
 * bridge serves them from these Drive REST routes (docs/nango.md).
 */
export function isNangoDriveReadDestination(destinationUrl: string): boolean {
  const url = new URL(destinationUrl);
  return (
    url.origin === "https://www.googleapis.com" &&
    !url.username &&
    !url.password &&
    !url.hash &&
    /^\/drive\/v3\/(?:files(?:\/[a-zA-Z0-9_-]+(?:\/export|\/permissions)?)?|about)$/u.test(
      url.pathname,
    )
  );
}
