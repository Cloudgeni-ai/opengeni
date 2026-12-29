import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  isReadOnlyPermissionSet,
} from "@opengeni/contracts";
import {
  type ActionCatalogEntry,
  appActionChangesState,
  findAppAction,
} from "@opengeni/contracts/app-actions";
import {
  stampDelegatedHumanAuthorization,
  stampWorkspacePersonAuthorization,
} from "@opengeni/core";
import type { z } from "zod";
import { stampActionAuditProvenance } from "../http/disconnect-audit-actor";
import { stampPersonPresent } from "../http/person-present";
import { markStoredApprovalClaim } from "../mcp/stored-approval-claim";
import { isRefusalHttpStatus, markToolRefusal } from "../mcp/tool-refusal";
import type { OrganizationActionCallInput } from "../organization-mcp";
import {
  type OrganizationActionContext,
  actionInOneWorkspace,
  browserOnly,
  externalPersonWorkspace,
  refusedForBillingManage,
} from "./caller";
import { pathParameters } from "./catalog-search";
import { failure, toolResult } from "./results";

/** Run one public action in process as the caller; the route's own checks decide. */
export async function callOrganizationAction(
  context: OrganizationActionContext,
  input: z.infer<typeof OrganizationActionCallInput>,
  options: {
    /** A fixed note added to a successful result, for the caller's surface. */
    note?: string | undefined;
    /**
     * A fixed refusal shown instead of the route's own 403 when that 403 is a
     * missing billing:manage permission, for the caller's surface. Other 403s
     * keep the route's answer.
     */
    billingForbidden?: string | undefined;
    /**
     * Mark an answer that says the call was refused, so a session's worker
     * counts it as refused and not as a failed tool. The text is the same.
     */
    markRefusals?: boolean | undefined;
  } = {},
): Promise<CallToolResult> {
  const refusal = (result: CallToolResult): CallToolResult =>
    options.markRefusals && result.isError ? markToolRefusal(result) : result;
  const outcome = await runOrganizationAction(context, input);
  // Refusals decided before any request, including everything someone who
  // uses Opengeni through another product can't reach, come first and are
  // never reworded here.
  if ("refused" in outcome) return refusal(outcome.refused);
  if (
    options.billingForbidden &&
    outcome.externalPerson !== true &&
    outcome.response.status === 403 &&
    (await refusedForBillingManage(outcome.response))
  ) {
    await outcome.response.body?.cancel();
    return refusal(failure(options.billingForbidden));
  }
  const { status } = outcome.response;
  const result = await toolResult(outcome.response, outcome.entry, input.query, {
    externalPerson: outcome.externalPerson === true,
    note: options.note,
  });
  // 403 is the route's answer that this person may not do it.
  return status === 403 || isRefusalHttpStatus(status) ? refusal(result) : result;
}

/**
 * Run one action as the caller and return the route's raw response, or the
 * refusal shown to the agent when the call can't be made at all. The same
 * request, proof and route checks as {@link callOrganizationAction}.
 */
export async function runOrganizationAction(
  context: OrganizationActionContext,
  input: z.infer<typeof OrganizationActionCallInput>,
  options: {
    /** A workspace tool call may use the person's stored approval for its operation. */
    claimStoredApproval?: boolean;
  } = {},
): Promise<
  | { response: Response; entry: ActionCatalogEntry; externalPerson?: true }
  | { refused: CallToolResult }
> {
  const entry = findAppAction(input.id);
  if (!entry) return { refused: failure(`No action "${input.id}". Search for it first.`) };
  if (entry.browserOnly) return { refused: browserOnly(entry) };
  const reads = entry.method === "GET" || entry.method === "HEAD";
  const externalWorkspace = externalPersonWorkspace(context.caller);
  if (context.caller.kind === "person" && context.caller.subjectId.startsWith("external_user:")) {
    // Decided before any request, in one step: anything outside this person's
    // one workspace can never succeed for them.
    if (
      !externalWorkspace ||
      !actionInOneWorkspace(entry) ||
      input.pathParameters.workspaceId !== externalWorkspace
    ) {
      return {
        refused: failure(
          `Nothing was run: this person uses this chat through another product, so app actions reach only this chat's workspace (workspaceId ${externalWorkspace ?? "unavailable"}). Organization-wide settings, billing and other workspaces aren't available here. Tell them plainly, without pointing them to a page.`,
        ),
      };
    }
  }
  if (
    context.caller.kind === "person" &&
    appActionChangesState(entry) &&
    isReadOnlyPermissionSet(context.caller.access.permissions)
  ) {
    return { refused: failure("This connection is read only, so it can't change anything.") };
  }
  let path = entry.path;
  for (const name of pathParameters(entry.path)) {
    const value = input.pathParameters[name];
    if (!value) return { refused: failure(`Missing path parameter ${name}.`) };
    // Encoding leaves "." alone, so a dot segment would reach another route.
    if (value === "." || value === "..")
      return { refused: failure(`Invalid path parameter ${name}.`) };
    path = path.replace(`:${name}`, encodeURIComponent(value));
  }
  const url = new URL(path, context.origin);
  if (url.pathname !== path) return { refused: failure("Invalid path parameters.") };
  for (const [key, value] of Object.entries(input.query)) {
    for (const each of Array.isArray(value) ? value : [value])
      url.searchParams.append(key, String(each));
  }
  const headers = new Headers({
    accept: "application/json",
    [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
  });
  if (context.caller.kind === "key") {
    headers.set("authorization", context.caller.authorization);
    if (context.caller.accessKey) headers.set("x-opengeni-access-key", context.caller.accessKey);
  }
  const body = reads ? undefined : JSON.stringify(input.body ?? {});
  if (body !== undefined) {
    headers.set("content-type", "application/json");
    // Exact length: the body-limit middleware otherwise rebuilds the Request,
    // and the person proof lives on this exact object.
    headers.set("content-length", String(Buffer.byteLength(body)));
  }
  const request = new Request(url, {
    method: entry.method,
    headers,
    ...(body !== undefined ? { body } : {}),
    ...(context.signal ? { signal: context.signal } : {}),
    redirect: "manual",
  });
  if (context.caller.kind === "person") {
    if (externalWorkspace) {
      stampWorkspacePersonAuthorization(
        request,
        {
          organizationId: context.caller.accountId,
          workspaceId: externalWorkspace,
          subjectId: context.caller.subjectId,
          permissions: context.caller.access.permissions,
        },
        context.outsideAgent ? { outsideAgent: context.outsideAgent } : {},
      );
    } else {
      stampDelegatedHumanAuthorization(
        request,
        {
          organizationId: context.caller.accountId,
          subjectId: context.caller.subjectId,
          permissions: context.caller.access.permissions,
          workspaceScope: context.caller.access.workspaceScope,
        },
        {
          ...(context.outsideAgent ? { outsideAgent: context.outsideAgent } : {}),
          ...(context.personInChat ? { personInChat: true } : {}),
          ...(context.ownChat ? { ownChat: true } : {}),
        },
      );
    }
    if (context.auditProvenance) stampActionAuditProvenance(request, context.auditProvenance);
    if (context.personPresent) stampPersonPresent(request, context.personPresent);
  }
  if (options.claimStoredApproval && context.caller.kind === "person")
    markStoredApprovalClaim(request);
  return {
    response: await context.dispatch(request),
    entry,
    ...(externalWorkspace ? { externalPerson: true } : {}),
  };
}
