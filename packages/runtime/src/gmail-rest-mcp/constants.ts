export const OFFICIAL_GMAIL_MCP_URL = "https://gmailmcp.googleapis.com/mcp/v1";

export const GMAIL_REST_API_BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

export const GOOGLE_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;

export const MAX_BODY_CHARS = 256 * 1024;

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;

export const GMAIL_DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;

export const GMAIL_BINARY_RESPONSE_MAX_BYTES =
  Math.ceil((GMAIL_DOWNLOAD_MAX_BYTES * 4) / 3) + 1024 * 1024;

export const MAX_PAGE_SIZE = 50;

export const REQUEST_TIMEOUT_MS = 15_000;

/** Messages described on the approval card itself. */
export const SAMPLE_LABELS = 3;

/** Stays under Gmail's per-user quota (metadata reads cost 5 units, 250 units/s). */
export const SELECTION_LABEL_CONCURRENCY = 8;

/** Labelling the whole selection must not hold up the approval for long. */
export const SELECTION_LABELS_BUDGET_MS = 45_000;

/**
 * The account was connected with less access than this tool needs. The person
 * is asked in the chat to allow more, through the same connect card.
 */
export const GMAIL_MORE_ACCESS_NEEDED =
  "Gmail has not been given access for this action yet. The person is asked in the chat to allow it; until they do, calling it again fails the same way.";

export const GMAIL_NOT_AVAILABLE_FOR_CONNECTION =
  "This Gmail action is not available for the connected account.";
