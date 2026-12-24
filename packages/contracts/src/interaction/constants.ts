export const INTERACTION_PROTOCOL_VERSION = 1 as const;

export const BROWSER_CONTROL_PROTOCOL_VERSION = INTERACTION_PROTOCOL_VERSION;

export const BROWSER_CONTROL_WEBSOCKET_PROTOCOL = "opengeni.browser.v1" as const;

export const COMPUTER_CONTROL_WEBSOCKET_PROTOCOL = "opengeni.computer.v1" as const;

export const COMPUTER_RFB_WEBSOCKET_PROTOCOL = "opengeni.computer.rfb.v1" as const;

export const BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX = "opengeni.auth." as const;

export const BROWSER_CONTROL_MAX_JSON_BYTES = 40 * 1024 * 1024;

export const BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES = 64 * 1024;

export const BROWSER_PROFILE_ARTIFACT_FORMAT =
  "opengeni.chromium-profile.v1+gzip+aes-256-gcm" as const;

export const BROWSER_STATE_ARTIFACT_CONTENT_TYPE =
  "application/vnd.opengeni.browser-profile+octet-stream" as const;

export const INTERACTION_MAX_SEMANTIC_NODES = 10_000;

export const INTERACTION_MAX_CHANGED_NODES = 2_000;

export const INTERACTION_MAX_DIAGNOSTIC_ENTRIES = 1_000;

export const INTERACTION_MAX_ACTIONS_PER_BATCH = 32;

/** A batch action resolves at most two locators (drag: from and to). */
export const INTERACTION_MAX_RESOLVED_ACTION_TARGETS = INTERACTION_MAX_ACTIONS_PER_BATCH * 2;

export const INTERACTION_MAX_RESOLVED_TARGET_TEXT = 200;

export const INTERACTION_MAX_WORKSPACE_FILES_PER_COMMAND = 100;

export const INTERACTION_MAX_CLIPBOARD_BYTES = 1024 * 1024;
