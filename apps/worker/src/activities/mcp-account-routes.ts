import type { McpConnectionAccountBinding, ToolAuthNeededPayload } from "@opengeni/contracts";
import { accountIdentity } from "@opengeni/core";

export function accountRouteAuthNeededPayload(
  payload: ToolAuthNeededPayload,
  bindings: readonly McpConnectionAccountBinding[] | null | undefined,
): ToolAuthNeededPayload {
  const binding = bindings?.find((candidate) => candidate.serverId === payload.serverId);
  return binding
    ? {
        ...payload,
        canonicalServerId: binding.canonicalServerId,
        connectionSubjectScope: binding.subjectScope,
        // Several accounts of one service fail alike: the card says which.
        accountLabel: accountIdentity(binding),
      }
    : payload;
}

export {
  apiIntegrationAccountLabels,
  expandMcpAccountRoutes,
  expandApiIntegrationAccountRoutes,
} from "@opengeni/core";
