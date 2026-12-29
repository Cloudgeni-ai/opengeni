import type { BrowserAction } from "@opengeni/contracts";

export type BrowserPermissionAction = Extract<BrowserAction, { type: "permission" }>;

/** Where a browser lets a session set permissions only in tabs it opened. */
export const PERMISSION_OPENED_TABS_ONLY =
  "A permission can be set only in a tab this session opened and no other session is using; open the site in a new tab and set it there.";

/** Each permission as `Browser.setPermission` takes it: a web Permissions API
 * descriptor, not Chrome's internal permission type (`audioCapture` and the
 * like, which only `Browser.grantPermissions` accepts). The motion sensors
 * share one Chrome permission, which any of their descriptors sets. */
export const CDP_PERMISSION_DESCRIPTORS: Readonly<
  Record<BrowserPermissionAction["permission"], Readonly<{ name: string; sysex?: true }>>
> = {
  geolocation: { name: "geolocation" },
  notifications: { name: "notifications" },
  camera: { name: "camera" },
  microphone: { name: "microphone" },
  midi: { name: "midi" },
  midi_sysex: { name: "midi", sysex: true },
  sensors: { name: "accelerometer" },
  idle_detection: { name: "idle-detection" },
  local_fonts: { name: "local-fonts" },
  window_management: { name: "window-management" },
};
