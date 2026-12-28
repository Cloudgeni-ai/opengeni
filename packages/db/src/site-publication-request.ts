import type { SessionAvatar, ToolGatewayIdentity } from "@opengeni/contracts";
import { isDeepStrictEqual } from "node:util";

/** Small request identity only: never HTML, source payloads, or content hashes. */
export function sitePublicationRequest(input: {
  uploadId?: string;
  title?: string;
  description?: string | null;
  avatar?: SessionAvatar | null;
  requestedSlug?: string | null;
  requestedTools?: ToolGatewayIdentity[];
  /** The tools as the caller declared them, before the server paired any; a retry repeats these. */
  declaredRequestedTools?: ToolGatewayIdentity[];
}) {
  const requestedTools = input.declaredRequestedTools ?? input.requestedTools;
  return {
    uploadId: input.uploadId ?? null,
    title: input.title ?? null,
    description: input.description === undefined ? { omitted: true } : input.description,
    requestedSlug: input.requestedSlug ?? null,
    // Only when given: receipts from before apps had one stay equal.
    ...(input.avatar === undefined ? {} : { avatar: input.avatar }),
    requestedTools:
      requestedTools === undefined
        ? null
        : requestedTools
            .map(({ serverId, toolName }) => [serverId, toolName])
            .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  };
}

export function sameSitePublicationRequest(
  recorded: unknown,
  input: Parameters<typeof sitePublicationRequest>[0],
) {
  // Old events predate the small receipt. Keep their original replay semantics.
  return recorded == null || isDeepStrictEqual(recorded, sitePublicationRequest(input));
}
