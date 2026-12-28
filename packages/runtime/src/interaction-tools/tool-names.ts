import { FIRST_PARTY_IN_PROCESS_TOOL_NAMES, type Permission } from "@opengeni/contracts";

export const INTERACTION_ATTEMPT_TOOL_NAMES = FIRST_PARTY_IN_PROCESS_TOOL_NAMES;

export type InteractionAttemptToolName = (typeof INTERACTION_ATTEMPT_TOOL_NAMES)[number];

export const TOOL_PERMISSION = {
  interaction_discover: "sessions:read",
  browser_open: "sessions:control",
  browser_tabs: "sessions:control",
  browser_observe: "sessions:read",
  browser_read: "sessions:read",
  browser_screenshot: "sessions:read",
  browser_act: "sessions:control",
  browser_clipboard: "sessions:read",
  browser_debug: "sessions:read",
  browser_downloads: "sessions:read",
  browser_download_save: ["sessions:control", "files:upload"],
  browser_record: ["sessions:control", "files:upload"],
  browser_auth: "sessions:control",
  interaction_request_human: "sessions:control",
  browser_identity: "sessions:control",
  browser_publish: "sessions:control",
  browser_lifecycle: "sessions:control",
  computer_open: "sessions:control",
  computer_targets: "sessions:read",
  computer_observe: "sessions:read",
  computer_clipboard: "sessions:read",
  computer_act: "sessions:control",
  computer_lifecycle: "sessions:control",
} as const satisfies Record<InteractionAttemptToolName, Permission | readonly Permission[]>;

export function hasToolPermission(
  permissions: readonly Permission[],
  required: Permission | readonly Permission[],
): boolean {
  return (
    permissions.includes("workspace:admin") ||
    (typeof required === "string" ? [required] : required).every((permission) =>
      permissions.includes(permission),
    )
  );
}
