export const POST_COMPACTION_CONTINUATION_EMPTY_CODE = "post_compaction_continuation_empty";

/** The cause of a failed read is not known: a few quick retries, as for other upstream errors. */
export const RETAINED_ATTACHMENT_UNAVAILABLE_CODE = "retained_attachment_unavailable";

/** A file the conversation already sent can never be read again as it was. */
export const RETAINED_ATTACHMENT_UNREADABLE_CODE = "retained_attachment_unreadable";

/** The chat may no longer read a file attached to this message; someone must share or replace it. */
export const FILE_UNAVAILABLE_CODE = "file_unavailable";

/** No sandbox host can take a new or woken sandbox right now. */
export const SANDBOX_CAPACITY_UNAVAILABLE_CODE = "sandbox_capacity_unavailable";

/** Any other failure answered by (or reaching) the sandbox control service. */
export const SANDBOX_SERVICE_UNAVAILABLE_CODE = "sandbox_service_unavailable";

/** The sandbox control service refused the request (configuration, auth, invalid input). */
export const SANDBOX_SERVICE_REFUSED_CODE = "sandbox_service_refused";

/** The code our Agents SDK patch puts on its run-start refusals of a live
 * provided session (root, users, groups, mounts, existing entries). */
export const PROVIDED_SESSION_MANIFEST_REFUSED = "provided_session_manifest_refused";

/** A tool server the customer attached refused access (HTTP 401 or 403) while it was set up. */
export const MCP_SERVER_ACCESS_REFUSED_CODE = "mcp_server_access_refused";

export const TOOL_PROVIDER_REFUSED_CODE = "tool_provider_refused";
