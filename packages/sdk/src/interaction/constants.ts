/** Public Browser/Computer protocol version. Driver and provider details stay private. */
export const INTERACTION_PROTOCOL_VERSION = 1 as const;

export const BROWSER_CONTROL_WEBSOCKET_PROTOCOL = "opengeni.browser.v1" as const;

export const COMPUTER_CONTROL_WEBSOCKET_PROTOCOL = "opengeni.computer.v1" as const;

export const BROWSER_CONTROL_WEBSOCKET_BEARER_PREFIX = "opengeni.auth." as const;

export const BROWSER_CONTROL_MAX_FRAME_HEADER_BYTES = 64 * 1024;

export const BROWSER_FRAME_MAX_BYTES = 24 * 1024 * 1024;

export const BROWSER_FRAME_MAX_DIMENSION = 32_768;

export const BROWSER_FRAME_MAX_PIXELS = 100_000_000;
