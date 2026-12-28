import type { ArtifactOutboxSettings } from "./artifact-services";
import type { Settings } from "./schema";

/**
 * The resolved NATS auth-callout responder config (M-AUTH). Present only when the
 * callout plane is FULLY configured: the account signing seed + the responder's own
 * login. When any piece is missing this returns null and the responder does not
 * start (selfhosted agents cannot connect — a graceful disabled state, never a boot
 * crash). The returned `accountSeed` is a secret; NEVER log it.
 */
export interface NatsCalloutConfig {
  /** The callout account SIGNING seed (`SA...`) — signs the user + response JWTs. */
  accountSeed: string;
  /** The target account NAME the user is placed into (the response `aud`). */
  accountName: string;
  /** The responder's NATS login (an `auth_callout.auth_users` user). */
  user: string;
  password: string;
  /** The responder's curve seed (`SX...`) when the server seals requests to it. */
  xkeySeed?: string;
}

export function resolveNatsCalloutConfig(settings: Settings): NatsCalloutConfig | null {
  const accountSeed = settings.selfhostedNatsCalloutAccountSeed?.trim();
  const accountName = settings.selfhostedNatsCalloutAccountName?.trim() || "APP";
  const user = settings.selfhostedNatsCalloutUser?.trim();
  const password = settings.selfhostedNatsCalloutPassword?.trim();
  const xkeySeed = settings.selfhostedNatsCalloutXkeySeed?.trim();
  if (!accountSeed || !user || !password) {
    return null;
  }
  return {
    accountSeed,
    accountName,
    user,
    password,
    ...(xkeySeed ? { xkeySeed } : {}),
  };
}

/**
 * A static NATS login. Present only when BOTH a user and password are set;
 * otherwise null and the connection is anonymous (local dev / a NATS without
 * auth_callout).
 */
export interface NatsControlPlaneAuth {
  user: string;
  password: string;
}

/** The shared login of releases before per-component users; see resolveNatsComponentAuth. */
export function resolveNatsControlPlaneAuth(
  settings: Pick<Settings, "selfhostedNatsControlUser" | "selfhostedNatsControlPassword">,
): NatsControlPlaneAuth | null {
  const user = settings.selfhostedNatsControlUser?.trim();
  const password = settings.selfhostedNatsControlPassword?.trim();
  if (!user || !password) {
    return null;
  }
  return { user, password };
}

function natsLogin(
  user: string | undefined,
  password: string | undefined,
): NatsControlPlaneAuth | null {
  const name = user?.trim();
  const secret = password?.trim();
  return name && secret ? { user: name, password: secret } : null;
}

/**
 * The NATS login a component signs in with: its own user (limited to its own
 * subjects, packages/events/src/nats-permissions.ts) when configured, otherwise
 * the shared login of earlier releases, otherwise none (anonymous).
 */
export function resolveNatsComponentAuth(
  settings: Pick<
    Settings,
    | "selfhostedNatsControlUser"
    | "selfhostedNatsControlPassword"
    | "natsApiUser"
    | "natsApiPassword"
    | "natsWorkerUser"
    | "natsWorkerPassword"
  >,
  component: "api" | "worker",
): NatsControlPlaneAuth | null {
  const own =
    component === "api"
      ? natsLogin(settings.natsApiUser, settings.natsApiPassword)
      : natsLogin(settings.natsWorkerUser, settings.natsWorkerPassword);
  return own ?? resolveNatsControlPlaneAuth(settings);
}

/** The artifact outbox dispatcher's NATS login, with the same fallback. */
export function resolveArtifactOutboxNatsAuth(
  settings: Pick<
    ArtifactOutboxSettings,
    | "selfhostedNatsControlUser"
    | "selfhostedNatsControlPassword"
    | "natsArtifactOutboxUser"
    | "natsArtifactOutboxPassword"
  >,
): NatsControlPlaneAuth | null {
  return (
    natsLogin(settings.natsArtifactOutboxUser, settings.natsArtifactOutboxPassword) ??
    resolveNatsControlPlaneAuth(settings)
  );
}

/**
 * The Connected Machine control signing configuration: the PEM private key the
 * API and workers sign with, and whether agents are handed its verification key.
 */
export function resolveControlSigning(
  settings: Pick<Settings, "selfhostedControlSigningKey" | "selfhostedControlSignaturesEnforced">,
): { privateKeyPem: string; enforced: boolean } | null {
  const raw = settings.selfhostedControlSigningKey?.trim();
  if (!raw) return null;
  // Env files and secret stores often carry a PEM on one line with literal \n,
  // or only its base64 body (shell-sourced .env files cannot hold spaces).
  const privateKeyPem = raw.startsWith("-----BEGIN")
    ? raw.replaceAll("\\n", "\n")
    : `-----BEGIN PRIVATE KEY-----\n${raw}\n-----END PRIVATE KEY-----\n`;
  return {
    privateKeyPem,
    enforced: settings.selfhostedControlSignaturesEnforced,
  };
}
