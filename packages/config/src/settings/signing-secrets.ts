import type { Settings } from "./schema";

const LOCAL_FIRST_PARTY_DELEGATION_SECRET = "opengeni-local-first-party-delegation-secret-v1";

/**
 * First-party session tools need a shared HMAC identity even in the unauthenticated
 * local product mode. A fixed local-only value is no broader than that mode's
 * existing access boundary, so it is used only when there is no shared-key
 * perimeter: once `authRequired` is on, a delegated bearer passes that perimeter,
 * so its signing secret must be one the deployment keeps private (an explicit
 * secret, otherwise the deployment access key). Managed deployments continue to
 * require an operator-provided secret.
 */
export function resolveFirstPartyDelegationSecret(settings: Settings): string | undefined {
  const explicit = settings.delegationSecret?.trim();
  if (explicit) return explicit;
  if (settings.authRequired) {
    const accessKey = settings.accessKey?.trim();
    return settings.productAccessMode !== "managed" && accessKey ? accessKey : undefined;
  }
  return settings.productAccessMode === "local" &&
    (settings.environment === "local" || settings.environment === "test")
    ? LOCAL_FIRST_PARTY_DELEGATION_SECRET
    : undefined;
}

/**
 * Every secret a delegated token, calling-workspace proof, frame grant or
 * cursor may verify under: the signing secret first, then the explicit
 * secret being retired (`OPENGENI_DELEGATION_SECRET_PREVIOUS`). Signers always
 * use {@link resolveFirstPartyDelegationSecret}. Empty when nothing can verify.
 */
export function resolveFirstPartyDelegationVerificationSecrets(settings: Settings): string[] {
  const current = resolveFirstPartyDelegationSecret(settings);
  if (!current) return [];
  const previous = settings.delegationSecret?.trim()
    ? settings.delegationSecretPrevious?.trim()
    : undefined;
  return previous && previous !== current ? [current, previous] : [current];
}

/**
 * Every Better Auth secret a session cookie, session-set CSRF token or stored
 * sign-in token may verify or decrypt under: the current secret first, then
 * the one being retired (`OPENGENI_BETTER_AUTH_SECRET_PREVIOUS`). Only the
 * current secret signs or encrypts. Empty without a current secret.
 */
export function resolveBetterAuthVerificationSecrets(
  settings: Pick<Settings, "betterAuthSecret" | "betterAuthSecretPrevious">,
): string[] {
  const current = settings.betterAuthSecret;
  if (!current?.trim()) return [];
  const previous = settings.betterAuthSecretPrevious;
  return previous?.trim() && previous.trim() !== current.trim() ? [current, previous] : [current];
}

/** Rotation settings that can't work as configured, as human-readable problems. */
export function signingSecretRotationIssues(settings: Settings): string[] {
  const issues: string[] = [];
  const pairs: Array<[string, string | undefined, string | undefined]> = [
    ["OPENGENI_DELEGATION_SECRET", settings.delegationSecret, settings.delegationSecretPrevious],
    ["OPENGENI_BETTER_AUTH_SECRET", settings.betterAuthSecret, settings.betterAuthSecretPrevious],
    [
      "OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET",
      settings.githubAppManifestStateSecret,
      settings.githubAppManifestStateSecretPrevious,
    ],
  ];
  for (const [name, current, previous] of pairs) {
    if (!previous?.trim()) continue;
    if (!current?.trim()) issues.push(`${name}_PREVIOUS requires ${name}`);
    else if (previous.trim() === current.trim())
      issues.push(`${name}_PREVIOUS must differ from ${name}`);
  }
  // Tokens Better Auth stores during a rotation carry a secret version; the
  // single-secret configuration can't read them once the rotation ends.
  if (settings.betterAuthSecretPrevious?.trim() && !settings.betterAuthSecretVersioned)
    issues.push(
      "OPENGENI_BETTER_AUTH_SECRET_PREVIOUS requires OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true (keep it set after the rotation)",
    );
  // These fall back to the delegation secret when unset, so rotating it would
  // silently invalidate every enrollment, stream and relay credential too.
  if (settings.delegationSecretPrevious?.trim()) {
    if (!settings.enrollmentSigningSecret?.trim())
      issues.push(
        "OPENGENI_ENROLLMENT_SIGNING_SECRET must be set to the delegation secret's value from before the rotation (a new value would invalidate every Connected Machine enrollment)",
      );
    if (!settings.streamTokenSecret?.trim())
      issues.push(
        "OPENGENI_STREAM_TOKEN_SECRET must be set to the delegation secret's value from before the rotation (a new value would invalidate every stream and relay credential)",
      );
  }
  return issues;
}

/**
 * Resolve the secret used to sign/verify scoped stream tokens (sandbox contract
 * §C.3). Falls back to `delegationSecret` (the same HMAC envelope family —
 * `ogs_` vs `ogd_` prefix) so a deployment that already carries a delegation
 * secret does not need a second one. Returns undefined when neither is set,
 * which drives the graceful-degrade (DesktopStream.transport:null).
 */
export function resolveStreamTokenSecret(settings: Settings): string | undefined {
  const explicit = settings.streamTokenSecret?.trim();
  if (explicit) {
    return explicit;
  }
  const delegation = settings.delegationSecret?.trim();
  return delegation ? delegation : undefined;
}

/**
 * True iff the desktop pixel plane must GRACEFULLY DEGRADE because desktop is
 * enabled but no stream-token secret is resolvable (stream-token availability contract). When true,
 * negotiateCapabilities forces DesktopStream.transport:null.
 */
export function streamTokenDegraded(settings: Settings): boolean {
  return settings.sandboxDesktopEnabled && resolveStreamTokenSecret(settings) === undefined;
}

/**
 * Resolve the secret the control plane signs the enrollment bearer credential
 * with (the `oge_` envelope the agent presents back — M5). Falls
 * back to `delegationSecret` (the same HMAC envelope family) so a deployment that
 * already carries a delegation secret needs no second one. Returns undefined when
 * neither is set; when selfhosted is enabled but this is undefined, the poll route
 * reports the credential plane disabled (graceful degrade, never a 500). NEVER log
 * the returned value.
 */
export function resolveEnrollmentSigningSecret(settings: Settings): string | undefined {
  const explicit = settings.enrollmentSigningSecret?.trim();
  if (explicit) {
    return explicit;
  }
  const delegation = settings.delegationSecret?.trim();
  return delegation ? delegation : undefined;
}

/**
 * Resolve the HMAC secret the control plane signs the agent's relay PRODUCER token
 * with (the `ogr_` envelope; M8b). The RELAY verifies the producer
 * token with the SAME secret (injected into the relay via env). Prefers an explicit
 * `selfhostedRelayTokenSecret`, then the `streamTokenSecret` (the relay already
 * needs that one to verify the viewer's `ogs_` token, so a single secret can back
 * both planes), then `delegationSecret` (same HMAC family). Returns undefined when
 * none is set — the enrollment poll then returns an empty relayToken (graceful
 * degrade; the stream plane is unavailable until configured). NEVER log the value.
 */
export function resolveRelayTokenSecret(settings: Settings): string | undefined {
  const explicit = settings.selfhostedRelayTokenSecret?.trim();
  if (explicit) {
    return explicit;
  }
  const stream = settings.streamTokenSecret?.trim();
  if (stream) {
    return stream;
  }
  const delegation = settings.delegationSecret?.trim();
  return delegation ? delegation : undefined;
}
