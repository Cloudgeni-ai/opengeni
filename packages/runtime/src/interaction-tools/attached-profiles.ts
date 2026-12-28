import {
  ATTACHED_BROWSER_UNAVAILABLE_CODE,
  type AttachedBrowserDeviceListResponse,
} from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import type { z } from "zod";
import type { AgentAttachedProfile } from "./schemas/browser-sessions";
import type { AgentAttachedBrowser, AgentAttachedBrowserBridge } from "./schemas/discovery";

export type AttachedProfileChoice = {
  chosen: z.infer<typeof AttachedBrowserDeviceListResponse>["devices"][number];
  others: z.infer<typeof AttachedBrowserDeviceListResponse>["devices"];
  machines: AttachedProfileMachines;
};

/** Where each attached profile is: its computer's plain name, and whether that
 * is the Connected Machine this session runs on now. */
type AttachedProfileMachines = {
  readonly thisMachine: string | null;
  machineOf(device: { enrollmentId: string }): { sandboxId: string | null; name: string | null };
};

function attachedProfileMachines(
  inventory: z.infer<typeof AttachedBrowserDeviceListResponse>,
  thisMachine: string | null,
): AttachedProfileMachines {
  const bridges = new Map(inventory.bridges.map((bridge) => [bridge.enrollmentId, bridge]));
  return {
    thisMachine,
    machineOf: (device) => {
      const bridge = bridges.get(device.enrollmentId);
      // An older API omits these fields; treat them as unknown.
      return { sandboxId: bridge?.sandboxId ?? null, name: bridge?.machineName ?? null };
    },
  };
}

/** The machine fields the model sees for one profile or bridge. */
function agentMachineFields(
  machines: AttachedProfileMachines,
  device: { enrollmentId: string },
): { machine?: string; onThisMachine?: true } {
  const machine = machines.machineOf(device);
  return {
    ...(machine.name ? { machine: machine.name } : {}),
    ...(machines.thisMachine !== null && machine.sandboxId === machines.thisMachine
      ? { onThisMachine: true as const }
      : {}),
  };
}

/** The person's own Chrome when browser_open names no profile: the only
 * connected profile, else the one whose tabs changed most recently (a device's
 * updatedAt moves with its tab inventory, not with heartbeats), preferring
 * profiles on the Connected Machine this session runs on (`thisMachine`, its
 * sandbox ID; null on a managed sandbox, which never hosts the person's
 * Chrome). */
export function chooseAttachedProfile(
  inventory: z.infer<typeof AttachedBrowserDeviceListResponse>,
  thisMachine: string | null,
  extensionUrl: string,
): AttachedProfileChoice {
  const machines = attachedProfileMachines(inventory, thisMachine);
  const usable = inventory.devices
    .filter((device) => device.state === "connected" && device.capabilities.debuggerAttachment)
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const chosen =
    (thisMachine !== null
      ? usable.find((device) => machines.machineOf(device).sandboxId === thisMachine)
      : undefined) ?? usable[0];
  if (!chosen) {
    throw new OpenGeniApiError(
      409,
      `Their own Chrome isn't connected right now, so you can't use it. The person needs to connect their computer for agents, then add the browser extension to their Chrome: ${extensionUrl}`,
      { code: ATTACHED_BROWSER_UNAVAILABLE_CODE, retryable: false },
    );
  }
  return { chosen, others: usable.filter((device) => device !== chosen), machines };
}

export function agentAttachedProfile(
  device: AttachedProfileChoice["chosen"],
  machines: AttachedProfileMachines,
): z.infer<typeof AgentAttachedProfile> {
  return {
    id: device.id,
    name: device.name,
    ...(device.profileLabel && device.profileLabel !== device.name
      ? { profileLabel: device.profileLabel }
      : {}),
    ...agentMachineFields(machines, device),
  };
}

/** Attached profiles are what the model selects. Bridges only explain why
 * none is available, so they are listed (online only) when no profile is.
 * Both name their computer; `thisMachine` is the sandbox ID of the Connected
 * Machine this session runs on, if any. */
export function agentAttachedInventory(
  inventory: z.infer<typeof AttachedBrowserDeviceListResponse>,
  thisMachine: string | null,
): {
  attachedBrowserBridges: z.infer<typeof AgentAttachedBrowserBridge>[];
  attachedBrowsers: z.infer<typeof AgentAttachedBrowser>[];
} {
  const machines = attachedProfileMachines(inventory, thisMachine);
  const attachedBrowsers = inventory.devices.map((device) => {
    const unsupported = Object.entries(device.capabilities)
      .filter(([, supported]) => !supported)
      .map(([capability]) => capability);
    return {
      id: device.id,
      name: device.name,
      ...(device.profileLabel ? { profileLabel: device.profileLabel } : {}),
      ...agentMachineFields(machines, device),
      browserName: device.browserName,
      platform: device.platform,
      state: device.state,
      tabCount: device.tabCount,
      ...(unsupported.length > 0 ? { unsupported } : {}),
    };
  });
  const anyConnected = inventory.devices.some((device) => device.state === "connected");
  const attachedBrowserBridges = anyConnected
    ? []
    : inventory.bridges
        .filter((bridge) => bridge.state === "online")
        .map((bridge) => ({
          enrollmentId: bridge.enrollmentId,
          ...agentMachineFields(machines, bridge),
          connectedProfileCount: bridge.connectedProfileCount,
        }));
  return { attachedBrowserBridges, attachedBrowsers };
}
