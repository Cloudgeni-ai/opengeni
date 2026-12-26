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
import { API_PUBLIC_ERROR_MESSAGE_MAX_BYTES, ApiHttpError } from "./http/api-error";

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

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** A name people wrote, in quotation marks and short enough that an id after
 * it is never cut off. */
function shortName(name: string, maxBytes: number): string {
  if (utf8Bytes(name) <= maxBytes) return `"${name}"`;
  let kept = "";
  for (const character of name) {
    if (utf8Bytes(kept + character) > maxBytes - utf8Bytes("…")) break;
    kept += character;
  }
  return `"${kept}…"`;
}

/** The refusal for a connected machine's id given as a `deviceId`: names the
 * machine and what this caller can use instead, that machine's own browsers
 * first. Names only as many browsers as fit whole in a public error message. */
export function machineAsAttachedBrowserMessage(
  machine: { sandboxId: string; machineName: string },
  inventory: AttachedBrowserDeviceListResponse,
): string {
  const wrongId = `This deviceId is the connected machine ${shortName(machine.machineName, 60)}, not an attached browser.`;
  const bridges = new Map(inventory.bridges.map((bridge) => [bridge.enrollmentId, bridge]));
  const onMachine = (device: { enrollmentId: string }) =>
    bridges.get(device.enrollmentId)?.sandboxId === machine.sandboxId;
  const usable = inventory.devices
    .filter((device) => device.state === "connected" && device.capabilities.debuggerAttachment)
    .sort((left, right) => Number(onMachine(right)) - Number(onMachine(left)));
  if (usable.length === 0)
    return `${wrongId} No attached browser you can use is connected right now. Leave out deviceId to get the steps for connecting one.`;
  const named = usable.map((device) => {
    const label =
      device.profileLabel && device.profileLabel !== device.name
        ? ` (${shortName(device.profileLabel, 40)})`
        : "";
    const on = bridges.get(device.enrollmentId)?.machineName;
    return `${shortName(device.name, 40)}${label}${on ? ` on ${shortName(on, 40)}` : ""}, deviceId ${device.id}`;
  });
  const message = (count: number) =>
    `${wrongId} To open a managed browser on that machine, use placement kind connected_machine with sandboxId ${machine.sandboxId}; this chat then runs there too. ` +
    `Attached browsers you can use: ${named.slice(0, count).join("; ")}${count < named.length ? `; and ${named.length - count} more` : ""}.`;
  let count = named.length;
  while (count > 1 && utf8Bytes(message(count)) > API_PUBLIC_ERROR_MESSAGE_MAX_BYTES) count -= 1;
  return message(count);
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
