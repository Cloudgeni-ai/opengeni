import {
  ATTACHED_BROWSER_UNAVAILABLE_CODE,
  type AccessGrant,
  type AttachedBrowserDeviceListResponse,
} from "@opengeni/contracts";
import { requireLiveAgentAttemptAuthorization, type ApiRouteDeps } from "@opengeni/core";
import {
  AttachedBrowserDeviceNotFoundError,
  type AttachedBrowserViewer,
  listAttachedBrowserDevices,
} from "@opengeni/db";
import { ApiHttpError } from "./http/api-error";

/**
 * The refusal for a person's own Chrome that can't be reached now: the
 * profile is disconnected, or the computer it is on is offline. The person
 * fixes it themselves (opening Chrome, turning the computer and its agent
 * back on, or reconnecting the browser extension), so it carries the code
 * that puts the Chrome setup card in an agent's chat.
 */
export function attachedBrowserUnavailableError(
  reason: "disconnected" | "machine_unavailable",
): ApiHttpError {
  return new ApiHttpError(409, {
    code: ATTACHED_BROWSER_UNAVAILABLE_CODE,
    message:
      reason === "disconnected"
        ? "This Chrome profile isn't connected now: Chrome or its browser extension isn't running on its computer, or the computer is offline. The person reconnects it on that computer."
        : "The computer this Chrome profile is on isn't connected now. The person reconnects it on that computer.",
    retryable: false,
  });
}

/**
 * The person whose machine access decides which attached browsers a caller
 * may see and control. Personal (Only me) machines belong to one person, so a
 * human sees and controls their own; an agent acts for the person who started
 * its turn (never merely for the workspace). Other callers (keys, services)
 * reach only machines that are not personal.
 */
export async function attachedBrowserViewer(
  deps: Pick<ApiRouteDeps, "db">,
  grant: AccessGrant,
  workspaceId: string,
): Promise<AttachedBrowserViewer> {
  let subjectId = grant.subjectId;
  if (grant.principalKind === "agent_attempt") {
    const callerSessionId = grant.metadata?.["sessionId"];
    if (typeof callerSessionId === "string") {
      const actor = await requireLiveAgentAttemptAuthorization(deps.db, grant, callerSessionId);
      subjectId = actor.initiatingHumanSubjectId ?? grant.subjectId;
    }
  }
  return { accountId: grant.accountId, workspaceId, subjectId };
}

/** At most this many attached browsers are named in one refusal. */
const NAMED_ATTACHED_BROWSERS = 10;

/** The refusal for a connected machine's id given as a `deviceId`: names the
 * machine, and the attached browsers this caller can use instead. */
export function machineAsAttachedBrowserMessage(
  machine: { sandboxId: string; machineName: string },
  inventory: AttachedBrowserDeviceListResponse,
): string {
  const machineNames = new Map(
    inventory.bridges.map((bridge) => [bridge.enrollmentId, bridge.machineName]),
  );
  const usable = inventory.devices.filter(
    (device) => device.state === "connected" && device.capabilities.debuggerAttachment,
  );
  const named = usable.slice(0, NAMED_ATTACHED_BROWSERS).map((device) => {
    const label =
      device.profileLabel && device.profileLabel !== device.name ? ` (${device.profileLabel})` : "";
    const on = machineNames.get(device.enrollmentId);
    return `"${device.name}"${label}${on ? ` on "${on}"` : ""}, deviceId ${device.id}`;
  });
  const more = usable.length - named.length;
  return [
    `This deviceId is the connected machine "${machine.machineName}", not an attached browser.`,
    named.length > 0
      ? `Attached browsers you can use: ${named.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`
      : "No attached browser you can use is connected right now.",
    `To open a managed browser on that machine instead, use placement kind connected_machine with sandboxId ${machine.sandboxId}.`,
  ].join(" ");
}

/** Explains a `deviceId` that is a connected machine the caller can use. Any
 * other failure, and one whose browsers can't be listed, is returned as is. */
export async function explainMachineAsAttachedBrowser(
  deps: Pick<ApiRouteDeps, "db">,
  grant: AccessGrant,
  workspaceId: string,
  error: unknown,
): Promise<unknown> {
  if (!(error instanceof AttachedBrowserDeviceNotFoundError) || !error.machine) return error;
  try {
    const inventory = await listAttachedBrowserDevices(
      deps.db,
      await attachedBrowserViewer(deps, grant, workspaceId),
    );
    return new AttachedBrowserDeviceNotFoundError(
      machineAsAttachedBrowserMessage(error.machine, inventory),
      error.machine,
    );
  } catch {
    return error;
  }
}
