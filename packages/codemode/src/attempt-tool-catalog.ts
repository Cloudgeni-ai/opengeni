import {
  ATTEMPT_TOOL_CATALOG_MAX_BYTES,
  AttemptToolCatalog,
  type AttemptToolCatalog as AttemptToolCatalogValue,
} from "@opengeni/contracts";
import {
  ToolGatewayCatalogIntegrityError as AttemptToolCatalogIntegrityError,
  ToolGatewayCatalogTooLargeError as AttemptToolCatalogTooLargeError,
  digestCanonicalJson,
} from "@opengeni/tool-gateway";
import { Buffer } from "node:buffer";

export function digestAttemptToolCatalog(catalog: Omit<AttemptToolCatalogValue, "digest">): string {
  const { createdAt: _createdAt, ...authoritative } = catalog;
  return digestCanonicalJson(authoritative);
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
  // JSON-schema records can retain caller-owned nested values after parsing.
  // Detach before freezing so neither side can mutate the other's snapshot.
  // This is the internal constructor, not a verifier of an externally supplied
  // digest. Validate the complete shape first, then hash the detached snapshot
  // once. Public/durable inputs still take verifyAttemptToolCatalog's full check.
  const catalog = AttemptToolCatalog.parse({
    ...structuredClone(input),
    digest: "0".repeat(64),
  });
  const { digest: _placeholder, ...unsigned } = catalog;
  catalog.digest = digestAttemptToolCatalog(unsigned);
  const verified = { catalog, byteLength: assertCatalogSize(catalog) };
  if (isPlainCatalogValue(verified.catalog)) {
    freezeCatalogValue(verified.catalog);
    immutableCatalogVerifications.set(verified.catalog, verified);
  }
  return verified.catalog;
}

function isPlainCatalogValue(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  // Freezing Date/Map/etc. does not freeze their internal mutable state.
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return false;
  for (const child of Object.values(value)) {
    if (!isPlainCatalogValue(child)) return false;
  }
  return true;
}

function freezeCatalogValue(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  for (const child of Object.values(value)) freezeCatalogValue(child);
  Object.freeze(value);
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
  const catalog = AttemptToolCatalog.parse(input);
  const byteLength = assertCatalogSize(catalog);
  const { digest, ...unsigned } = catalog;
  if (digestAttemptToolCatalog(unsigned) !== digest) {
    throw new AttemptToolCatalogIntegrityError();
  }
  return { catalog, byteLength };
}

function assertCatalogSize(catalog: AttemptToolCatalogValue): number {
  const byteLength = Buffer.byteLength(JSON.stringify(catalog), "utf8");
  if (byteLength > ATTEMPT_TOOL_CATALOG_MAX_BYTES) {
    throw new AttemptToolCatalogTooLargeError();
  }
  return byteLength;
}
