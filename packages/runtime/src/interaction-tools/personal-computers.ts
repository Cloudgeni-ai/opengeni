import { ATTACHED_BROWSER_UNAVAILABLE_CODE, type InteractionPlacement } from "@opengeni/contracts";
import { OpenGeniApiError } from "@opengeni/sdk";
import type { z } from "zod";
import type { InteractionToolContext } from "./context";
import type { InteractionPlacementTransport } from "./placement";
import type { ComputerOpenInput } from "./schemas/computers";
import type { AgentMachine } from "./schemas/discovery";

export function lookUpPersonalComputers(
  tools: InteractionToolContext,
): Promise<PersonalComputer[] | null> {
  if (!tools.personalComputersLookup) {
    const lookup: Promise<PersonalComputer[] | null> = onlinePersonalComputers(
      tools.input.transport,
      tools.input.workspaceId,
      tools.input.sessionId,
    ).then((computers) => {
      if (computers === null && tools.personalComputersLookup === lookup)
        tools.personalComputersLookup = undefined;
      return computers;
    });
    tools.personalComputersLookup = lookup;
  }
  return tools.personalComputersLookup;
}

/**
 * Whether a session runs on a Connected Machine discovery lists as offline.
 * Such a session is not one of the person's computers to offer; it only
 * becomes usable again when its machine is back. A machine missing from the
 * list (for example one listed for another subject) is not known to be gone,
 * so its sessions stay; without a machine list nothing is hidden.
 */
export function onOfflineMachine(
  placement: z.infer<typeof InteractionPlacement>,
  machines: ReadonlyArray<z.infer<typeof AgentMachine>> | undefined,
): boolean {
  if (!machines || placement.kind !== "connected_machine") return false;
  const machine = machines.find((entry) => entry.placement.sandboxId === placement.sandboxId);
  return machine?.state === "offline";
}

/** The most records of each kind the model sees from one discovery. */
export const DISCOVERY_MODEL_LIST_LIMIT = 50;

/** The most of the person's computers one computer_open result names. */
const PERSONAL_COMPUTERS_NAMED_LIMIT = 3;

/** The longest an open on the chat's own computer waits to name them. */
export const PERSONAL_COMPUTERS_WAIT_MS = 250;

/** The longest one read of the person's computers may run before it is dropped. */
const PERSONAL_COMPUTERS_LOOKUP_TIMEOUT_MS = 5_000;

export type PersonalComputer = { name: string; os: string; sandboxId: string };

/**
 * The person's own Connected Machines (connected for themselves, not shared
 * with the workspace) that are online with a screen, as the person who
 * started the turn sees them. Empty when there are none; null when they
 * cannot be listed in time: naming them only helps, so a failed or slow read
 * must never fail an open.
 */
async function onlinePersonalComputers(
  transport: InteractionPlacementTransport,
  workspaceId: string,
  sessionId: string,
): Promise<PersonalComputer[] | null> {
  if (!transport.listMachines) return [];
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const listed = await Promise.race([
      transport.listMachines(workspaceId, { sessionId, signal: abort.signal }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          abort.abort();
          resolve(null);
        }, PERSONAL_COMPUTERS_LOOKUP_TIMEOUT_MS);
        (timer as { unref?: () => void }).unref?.();
      }),
    ]);
    if (!listed) return null;
    return listed.machines
      .filter(
        (machine) =>
          machine.kind === "selfhosted" &&
          !machine.isSessionGroup &&
          machine.scope === "user" &&
          machine.state === "online" &&
          machine.hasDisplay,
      )
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((machine) => ({ name: machine.name, os: machine.os, sandboxId: machine.sandboxId }));
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The value once settled within `ms`, or undefined: the wait never rejects. */
export async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The line a computer_open result adds when it opened the chat's own cloud
 * computer while the person has computers of their own online: a request
 * about "my computer" means one of theirs, which one more open reaches. */
export function personalComputersNote(computers: readonly PersonalComputer[]): string {
  const one = computers.length === 1;
  return `This is this chat's own cloud computer, not the person's. Their online computer${one ? "" : "s"}: ${namedPersonalComputers(computers)}. To use ${one ? "it" : "one"}, call computer_open with ${one ? "that" : "its"} placement; this chat then runs there.`;
}

/** The person's computers as a result names them: name, OS and placement. */
function namedPersonalComputers(computers: readonly PersonalComputer[]): string {
  return computers
    .slice(0, PERSONAL_COMPUTERS_NAMED_LIMIT)
    .map(
      (computer) =>
        `${JSON.stringify(computer.name)
          .replace(/\u2028/gu, "\\u2028")
          .replace(
            /\u2029/gu,
            "\\u2029",
          )} (${computer.os}), placement {"kind":"connected_machine","sandboxId":"${computer.sandboxId}"}`,
    )
    .join("; ");
}

/** The refusal code for a Chrome profile's computer that can't be reached
 * while another computer of the person's is online. It has no setup card:
 * nothing needs reconnecting, the agent opens one of those instead. */
const ATTACHED_COMPUTER_UNAVAILABLE_CODE = "attached_computer_unavailable";

/**
 * A computer_open with an attached_device placement reaches a screen only
 * through the computer that Chrome profile is on. When that profile can't be
 * reached, the person may still have a computer online (often the same one,
 * connected again under a new machine entry), so the refusal names those with
 * their placements instead of only asking for Chrome to be reconnected. With
 * none online, or when they can't be listed, the refusal is unchanged.
 */
export async function withReachableComputers(
  error: unknown,
  placement: z.output<typeof ComputerOpenInput>["placement"],
  lookUp: () => Promise<PersonalComputer[] | null>,
): Promise<unknown> {
  if (
    placement?.kind !== "attached_device" ||
    !(error instanceof OpenGeniApiError) ||
    error.code !== ATTACHED_BROWSER_UNAVAILABLE_CODE
  )
    return error;
  const computers = await lookUp().catch(() => null);
  if (!computers || computers.length === 0) return error;
  const one = computers.length === 1;
  return new OpenGeniApiError(
    error.status,
    `A Chrome profile's id opens a screen only through the computer that profile is on, and this profile can't be reached now. The person's online computer${one ? "" : "s"}: ${namedPersonalComputers(computers)}. To use ${one ? "it" : "one"}, call computer_open with ${one ? "that" : "its"} placement; this chat then runs there.`,
    {
      code: ATTACHED_COMPUTER_UNAVAILABLE_CODE,
      retryable: false,
      correlationId: error.correlationId,
    },
  );
}
