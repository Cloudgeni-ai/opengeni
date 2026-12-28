import type { DelegatedHumanAuthorization } from "./access-context";

/**
 * Proofs whose selected workspaces say where the person is (a published Site's
 * viewer, their own chat), not a limit they chose for a credential.
 */
export const limitedCredentialExemptProofs = new WeakSet<DelegatedHumanAuthorization>();

/** Grant metadata key set on grants of a credential limited to selected workspaces. */
export const LIMITED_CREDENTIAL_GRANT_METADATA_KEY = "limitedCredential";

/**
 * Whether a grant was resolved from a person's credential (a personal API key
 * or a connected agent) limited to selected workspaces. Set only by the server;
 * it narrows what messages sent with the grant may use.
 */
export function grantFromLimitedCredential(
  grant: { metadata?: Record<string, unknown> | undefined } | null | undefined,
): boolean {
  return Boolean(
    grant?.metadata && Object.hasOwn(grant.metadata, LIMITED_CREDENTIAL_GRANT_METADATA_KEY),
  );
}

export function withLimitedCredentialMetadata<
  T extends { metadata?: Record<string, unknown> | undefined },
>(grant: T, proof: DelegatedHumanAuthorization): T {
  if (proof.workspaceScope.kind !== "selected" || limitedCredentialExemptProofs.has(proof)) {
    return grant;
  }
  return {
    ...grant,
    metadata: { ...grant.metadata, [LIMITED_CREDENTIAL_GRANT_METADATA_KEY]: true },
  };
}
