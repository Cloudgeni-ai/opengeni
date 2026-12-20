/**
 * Where a fresh new chat runs before the person picks in "Runs on", shared by
 * the web composer and the native apps. No DOM, no React.
 */
import type { MachineView } from "@opengeni/sdk";
import type { OpenGeniText } from "./messages/runtime";
import { isMachineComputeSelectable } from "./session-admission-model";

/** The saved default placement: a managed sandbox or one Connected Machine. */
export type WorkspaceDefaultMachine =
  | { kind: "managed" }
  | { kind: "machine"; targetSandboxId: string };

/** The workspace's saved default placement, or null when it has none (read leniently). */
export function workspaceDefaultMachine(
  settings: Record<string, unknown> | undefined,
): WorkspaceDefaultMachine | null {
  const value = settings?.defaultExecutionTarget;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if ("kind" in value && value.kind === "managed") return { kind: "managed" };
  if (
    "kind" in value &&
    value.kind === "machine" &&
    "targetSandboxId" in value &&
    typeof value.targetSandboxId === "string" &&
    value.targetSandboxId
  )
    return { kind: "machine", targetSandboxId: value.targetSandboxId };
  return null;
}

/**
 * The placement a fresh new chat starts on, as the server applies it: the
 * person's own default ("Your default machine", which the new-session draft
 * names only while it is usable) before the workspace default. Null means
 * neither is set, so the deployment's own default applies.
 */
export function newChatDefaultMachine(
  memberTarget: WorkspaceDefaultMachine | null | undefined,
  settings: Record<string, unknown> | undefined,
): WorkspaceDefaultMachine | null {
  return memberTarget ?? workspaceDefaultMachine(settings);
}

/**
 * Why a new chat that would run on this Connected Machine (chosen, or the
 * default) can't be sent now, or null when it can. An offline machine is named
 * so the person can reconnect it or choose another place; the chat is never
 * sent somewhere else instead.
 */
export function newChatMachineNotice(
  t: OpenGeniText,
  input: {
    machines: readonly Pick<MachineView, "sandboxId" | "name" | "state">[];
    /** False when the machine list couldn't be read: nothing is known about the machine. */
    machinesLoaded: boolean;
    sandboxId: string;
  },
): string | null {
  const machine = input.machines.find((each) => each.sandboxId === input.sandboxId);
  if (machine) {
    return isMachineComputeSelectable(machine.state)
      ? null
      : t("lib.format.newChatMachineOffline", { machine: machine.name });
  }
  return input.machinesLoaded ? t("lib.format.newChatMachineUnavailable") : null;
}
