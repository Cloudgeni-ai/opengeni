import {
  ATTEMPT_TOOL_CATALOG_MAX_BYTES,
  ToolGatewayCatalog,
  toolGatewayCatalogOfValidated,
  type ToolGatewayCatalog as ToolGatewayCatalogValue,
  type ToolGatewayCatalogEntry,
} from "@opengeni/contracts";
import {
  catalogJsonBytes,
  digestCatalogRecord,
  hasKnownCatalogEntries,
  isKnownCatalogEntry,
} from "./known-entries";
import { ToolGatewayCatalogIntegrityError, ToolGatewayCatalogTooLargeError } from "./errors";

export { compareCanonicalStrings, digestCanonicalJson } from "./canonical-json";

export function digestToolGatewayCatalog(catalog: Omit<ToolGatewayCatalogValue, "digest">): string {
  const { createdAt: _createdAt, ...authoritative } = catalog;
  return digestCatalogRecord(authoritative);
}

/** The catalog contract, for a catalog whose entries were already validated one by one. */
const CatalogOfKnownEntries = toolGatewayCatalogOfValidated(isKnownCatalogEntry);

/** `ToolGatewayCatalog.parse`, without validating known entries again. */
export function parseToolGatewayCatalog(input: unknown): ToolGatewayCatalogValue {
  return (hasKnownCatalogEntries(input) ? CatalogOfKnownEntries : ToolGatewayCatalog).parse(input);
}

export function parseVerifiedToolGatewayCatalog(input: unknown): ToolGatewayCatalogValue {
  const catalog = parseToolGatewayCatalog(input);
  assertCatalogSize(catalog);
  const { digest, ...unsigned } = catalog;
  if (digestToolGatewayCatalog(unsigned) !== digest) {
    throw new ToolGatewayCatalogIntegrityError();
  }
  return catalog;
}

/** Public definition precondition, not an authorization receipt or remote revision lock. */
export function digestToolGatewayDefinition(
  scope: { accountId: string; workspaceId: string },
  entry: ToolGatewayCatalogEntry,
): string {
  return digestCatalogRecord({
    domain: "opengeni.tool-definition",
    version: 1,
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    entry,
  });
}

export function assertToolGatewayCatalogSize(catalog: ToolGatewayCatalogValue): void {
  assertCatalogSize(catalog);
}

function assertCatalogSize(catalog: ToolGatewayCatalogValue): void {
  if (catalogJsonBytes(catalog) > ATTEMPT_TOOL_CATALOG_MAX_BYTES) {
    throw new ToolGatewayCatalogTooLargeError();
  }
}
