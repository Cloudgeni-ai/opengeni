import type { AccessContext } from "@opengeni/contracts";
import { accountScopedApiKeyWorkspaceAuthority } from "@opengeni/core";
import { ApiHttpError } from "../../http/api-error";

export function workspaceUpdateRequestsSettings(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.hasOwnProperty.call(value, "settings")
  );
}

export function workspaceUpdateRequestsAccountTransfer(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.prototype.hasOwnProperty.call(value, "accountId")
  );
}

/**
 * Owning organization for `PUT /v1/workspaces/external`. An organization API
 * key can only ever create workspaces in its own organization, so an omitted
 * `accountId` resolves to that organization. Every other caller - notably a
 * human who may belong to several organizations - must name it explicitly;
 * guessing a default there could create the workspace in the wrong tenant.
 */
export function externalWorkspaceAccountId(
  context: AccessContext,
  requested: string | undefined,
): string {
  if (requested !== undefined) return requested;
  const organizationKey = accountScopedApiKeyWorkspaceAuthority(context);
  if (organizationKey) return organizationKey.accountId;
  throw new ApiHttpError(400, {
    code: "validation_failed",
    message:
      "Invalid request body: accountId: required - pass the id of the organization that will own the workspace (only an organization API key may omit it).",
    retryable: false,
    details: {
      code: "invalid_request_body",
      issues: [{ path: "accountId", message: "Required" }],
      omittedIssueCount: 0,
    },
  });
}
