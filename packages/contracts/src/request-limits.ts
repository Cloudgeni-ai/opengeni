/**
 * The largest JSON request body the API accepts. It also bounds the longest
 * message a person can type or paste into a chat: message text has no smaller
 * limit of its own.
 */
export const API_MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
