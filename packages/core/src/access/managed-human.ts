import type { AccessContext } from "@opengeni/contracts";
import { canonicalManagedCookieContexts } from "./access-context";

/** The verified Better Auth session (its id and user) behind a canonical managed-cookie context. */
export const managedCookieSessions = new WeakMap<
  AccessContext,
  { authUserId: string; authSessionId: string }
>();

type ManagedHumanClient = {
  authUserId: string;
  platform: import("@opengeni/contracts").AiProcessingConsentPlatform;
  authMethod: "cookie" | "native_bearer";
};

const managedHumanClients = new WeakMap<AccessContext, ManagedHumanClient>();

/** Client provenance from the authenticated Better Auth session, not request headers or grants. */
export function managedHumanClientForAccessContext(
  context: AccessContext,
): ManagedHumanClient | null {
  const client = managedHumanClients.get(context);
  return client ? { ...client } : null;
}

/** The app a stored Better Auth session was signed in for. Null for the web and anything unclear. */
export function nativeAppPlatformOfSession(
  session: Record<string, unknown> | undefined,
): Exclude<ManagedHumanClient["platform"], "web"> | null {
  const labels = {
    ios: "iOS",
    android: "Android",
    macos: "macOS",
    windows: "Windows",
    linux: "Linux",
    office: "Office add-in",
  } as const;
  const platform = (Object.keys(labels) as (keyof typeof labels)[]).find((key) => {
    if (session?.nativeAppPlatform != null) return session.nativeAppPlatform === key;
    // During rollout, old API replicas still mint device sessions without a
    // platform field. Read their stored device label, not the incoming UA. The
    // first servers wrote it with a capital G, and those sessions can live on.
    const userAgent = session?.userAgent;
    return (
      typeof userAgent === "string" &&
      [`Opengeni app (${labels[key]}`, `OpenGeni app (${labels[key]}`].some(
        (prefix) => userAgent === `${prefix})` || userAgent.startsWith(`${prefix}; `),
      )
    );
  });
  return platform ?? null;
}

export function stampManagedHumanClient(
  context: AccessContext,
  authUserId: string,
  session: Record<string, unknown> | undefined,
  authMethod: ManagedHumanClient["authMethod"],
): void {
  if (context.subjectId !== `user:${authUserId}`) return;
  const platform = nativeAppPlatformOfSession(session) ?? "web";
  managedHumanClients.set(context, { authUserId, platform, authMethod });
}

/**
 * The person signed in in this browser session, with the session's id, from
 * how access resolution actually authenticated the request (never from
 * request headers). Null for an approved native app, an agent or API key
 * acting as a person, organization and workspace API keys, services,
 * host-signed delegation, external people and local installs.
 */
export function managedBrowserSessionForAccessContext(
  context: AccessContext,
): { authUserId: string; authSessionId: string } | null {
  if (context.mode !== "managed" || !context.subjectId.startsWith("user:")) return null;
  const session = managedCookieSessions.get(context);
  if (!canonicalManagedCookieContexts.has(context) || !session) return null;
  return { ...session };
}
