/**
 * Internal header from the request policy to the Bedrock transport: the cache
 * fields were added by Opengeni, so the transport may step back from them.
 * Removed before signing; never sent.
 */
export const BEDROCK_INJECTED_CACHE_HEADER = "x-opengeni-bedrock-injected-cache";
