import {
  ATTEMPT_TOOL_CATALOG_MAX_BYTES,
  AttemptToolCatalog,
  attemptToolCatalogOfValidated,
  type AttemptToolCatalog as AttemptToolCatalogValue,
} from "@opengeni/contracts";
import {
  ToolGatewayCatalogIntegrityError as AttemptToolCatalogIntegrityError,
  ToolGatewayCatalogTooLargeError as AttemptToolCatalogTooLargeError,
  catalogJsonBytes,
  digestCatalogRecord,
  hasKnownCatalogEntries,
  isKnownCatalogEntry,
} from "@opengeni/tool-gateway";

export function digestAttemptToolCatalog(catalog: Omit<AttemptToolCatalogValue, "digest">): string {
  const { createdAt: _createdAt, ...authoritative } = catalog;
  return digestCatalogRecord(authoritative);
}

/** The catalog contract, for a catalog whose entries were already validated one by one. */
const CatalogOfKnownEntries = attemptToolCatalogOfValidated(isKnownCatalogEntry);

/** `AttemptToolCatalog.parse`, without validating known entries again. */
function parseCatalog(input: unknown): AttemptToolCatalogValue {
  return (hasKnownCatalogEntries(input) ? CatalogOfKnownEntries : AttemptToolCatalog).parse(input);
}

export function parseVerifiedAttemptToolCatalog(input: unknown): AttemptToolCatalogValue {
  return verifyAttemptToolCatalog(input).catalog;
}

// Only snapshots constructed here enter this identity cache. A digest supplied
// by a caller, a frozen object, or a JSON copy is not evidence of verification.
// Weak keys retain no catalog beyond the lifetime of its ordinary consumers.
const immutableCatalogVerifications = new WeakMap<
  object,
  { catalog: AttemptToolCatalogValue; byteLength: number }
>();

export function immutableVerifiedCatalog(
  input: Omit<AttemptToolCatalogValue, "digest">,
): AttemptToolCatalogValue {
  // A runtime caller can supply an extra scope property despite the TS type.
  // The old construction rejected a supplied digest rather than re-signing it.
  if ("digest" in input && input.digest !== undefined) {
    throw new AttemptToolCatalogIntegrityError();
  }
  // This is the internal constructor, not a verifier of an externally supplied
  // digest. Validate the complete shape first, then hash the snapshot once.
  // Known entries are already detached from the caller and frozen; any other
  // is detached here. Public/durable inputs still take verifyAttemptToolCatalog's
  // full check.
  const detached = hasKnownCatalogEntries(input) ? input : structuredClone(input);
  const catalog = parseCatalog({ ...detached, digest: "0".repeat(64) });
  const { digest: _placeholder, ...unsigned } = catalog;
  catalog.digest = digestAttemptToolCatalog(unsigned);
  const verified = { catalog, byteLength: assertCatalogSize(catalog) };
  if (hasKnownCatalogEntries(catalog)) {
    Object.freeze(catalog.firstPartyMcpPermissions);
    Object.freeze(catalog.entries);
    Object.freeze(catalog);
    immutableCatalogVerifications.set(catalog, verified);
  }
  return catalog;
}

/** Verifies a catalog and also reports its serialized UTF-8 size. */
export function verifyAttemptToolCatalog(input: unknown): {
  catalog: AttemptToolCatalogValue;
  byteLength: number;
} {
  if (input !== null && typeof input === "object") {
    const verified = immutableCatalogVerifications.get(input);
    if (verified) return { ...verified };
  }
  const catalog = parseCatalog(input);
  const byteLength = assertCatalogSize(catalog);
  const { digest, ...unsigned } = catalog;
  if (digestAttemptToolCatalog(unsigned) !== digest) {
    throw new AttemptToolCatalogIntegrityError();
  }
  return { catalog, byteLength };
}

function assertCatalogSize(catalog: AttemptToolCatalogValue): number {
  const byteLength = catalogJsonBytes(catalog);
  if (byteLength > ATTEMPT_TOOL_CATALOG_MAX_BYTES) {
    throw new AttemptToolCatalogTooLargeError();
  }
  return byteLength;
}

export { perCatalogEntry, withKnownCatalogEntries } from "@opengeni/tool-gateway";
