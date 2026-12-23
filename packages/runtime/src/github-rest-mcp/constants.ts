export const GITHUB_REST_API_ORIGIN = "https://api.github.com";

export const GITHUB_REST_MCP_APP_SERVER_ID = "github_app";

export const GITHUB_REST_MCP_PERSONAL_SERVER_ID = "github_personal";

export const GITHUB_API_VERSION = "2022-11-28";

export const RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

export const REQUEST_TIMEOUT_MS = 20_000;

export const MAX_PAGE_SIZE = 50;

export const MAX_TEXT = 64 * 1024;

export const LOG_DEFAULT_BYTES = 32 * 1024;

export const LOG_MAX_BYTES = 256 * 1024;

/**
 * Without range support from the log host, a read streams the log and stops
 * here. Hosts that honour Range (GitHub's log storage does) have no limit.
 */
export const LOG_SCAN_MAX_BYTES = 64 * 1024 * 1024;

export const ORGANIZATION_SCAN_PAGES = 10;

export const CHECKS_SCAN_PAGES = 20;

/** Checks can carry long output, so a larger page can pass RESPONSE_MAX_BYTES. */
export const CHECKS_PAGE_SIZE = 50;

/** How many check runs, and how many statuses, a checks summary lists. */
export const CHECKS_SUMMARY_ITEMS = 50;

export const CONNECTOR_OUTCOME_META_KEY = "opengeni/connectorActionOutcome";
