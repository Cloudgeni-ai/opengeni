// Loaded before the app modules in the Connected Machine card preview: with
// ?state=desktop it stands in for the desktop app's bridge, with this computer
// already connected, as when the card is shown inside the desktop app.
import { DESKTOP_BRIDGE_GLOBAL, DESKTOP_BRIDGE_VERSION } from "@opengeni/sdk/desktop-bridge";
import type { ThisComputerStatus } from "@opengeni/sdk/this-computer";

export const DESKTOP_MACHINE_NAME = "Kari's MacBook Pro";

if (new URLSearchParams(window.location.search).get("state") === "desktop") {
  const status: ThisComputerStatus = {
    state: "connected",
    busy: false,
    error: null,
    machineName: DESKTOP_MACHINE_NAME,
    enrollmentId: "enr-mac",
    permissions: [],
  };
  (globalThis as Record<string, unknown>)[DESKTOP_BRIDGE_GLOBAL] = {
    version: DESKTOP_BRIDGE_VERSION,
    platform: "macos",
    productName: "Opengeni",
    capabilities: ["thisComputer"],
    thisComputer: {
      status: async () => status,
      connect: async () => status,
      pause: async () => {},
      resume: async () => {},
      onChange: () => () => {},
    },
  };
}
