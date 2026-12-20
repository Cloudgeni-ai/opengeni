/**
 * User-facing names for where a session's commands run, shared by the web
 * sandbox switcher and every timeline that labels command rows ("on Cloud
 * sandbox · …"). No DOM, no React.
 */
import type { SandboxBackend } from "@opengeni/sdk";
import type { MachineView } from "./types/machines";
import { type OpenGeniText } from "./messages/runtime";
import { isMachineComputeSelectable } from "./session-admission-model";

export const CLOUD_SANDBOX_LABEL = (t: OpenGeniText) => t("sandboxLabelModel.cloudSandbox");
export const NO_SANDBOX_LABEL = (t: OpenGeniText) => t("sandboxLabelModel.noSandbox");
export const LOCAL_SANDBOX_LABEL = (t: OpenGeniText) => t("sandboxLabelModel.localSandbox");

/**
 * User-facing name for a session's own managed box. Hosting vendors (Modal,
 * Daytona, ...) are deployment detail, not something a user chose, so hosted
 * providers read as the neutral "Cloud sandbox" and the local-dev Docker box as
 * "Local sandbox". The local backend runs directly on the host, so it keeps the
 * honest "this computer" instead of implying isolation. Connected Machines keep
 * their own names.
 */
export function sessionSandboxLabel(t: OpenGeniText, backend: SandboxBackend | string): string {
  if (backend === "none") return NO_SANDBOX_LABEL(t);
  if (backend === "local") return t("sandboxLabelModel.thisComputer");
  if (backend === "docker") return LOCAL_SANDBOX_LABEL(t);
  return CLOUD_SANDBOX_LABEL(t);
}

/** Display name for a fleet row: the session's own box never shows its vendor. */
export function machineDisplayName(
  t: OpenGeniText,
  machine: Pick<MachineView, "isSessionGroup" | "kind" | "name">,
): string {
  return machine.isSessionGroup ? sessionSandboxLabel(t, machine.kind) : machine.name;
}

/**
 * Who can use a Connected Machine, in the words of the Connect dialog's
 * "Who can use it?" choice: a personal machine is "Only me" (its owner, in any
 * workspace they can access), a workspace machine is shared with that
 * workspace's members, and an organization machine with the whole organization.
 */
export function machineScopeLabel(t: OpenGeniText, scope: MachineView["scope"]): string {
  if (scope === "user") return t("sandboxLabelModel.onlyMe");
  if (scope === "organization") return t("sandboxLabelModel.organization");
  return t("sandboxLabelModel.workspace");
}

/**
 * The kind of computer in a person's words: "Mac", "Linux", "Windows". The
 * processor architecture is detail nobody picks a machine by; callers that
 * want it can show `machineSystemDetail` in a tooltip.
 */
export function machinePlatformLabel(t: OpenGeniText, os: string): string {
  const normalized = os.toLowerCase();
  if (normalized === "macos" || normalized === "darwin") return t("sandboxLabelModel.mac");
  if (normalized === "linux") return t("sandboxLabelModel.linux");
  if (normalized === "windows" || normalized === "win32") return t("sandboxLabelModel.windows");
  return os;
}

/** The exact system, for a tooltip: "macos/aarch64". */
export function machineSystemDetail(machine: Pick<MachineView, "os" | "arch">): string {
  return machine.arch ? `${machine.os}/${machine.arch}` : machine.os;
}

/**
 * Whether agents can use the machine's screen, the one thing about a machine
 * that decides whether "use my computer" works there: a machine without a
 * screen, one with a screen its owner didn't share, or one whose screen agents
 * may see and use.
 */
export function machineScreenLabel(
  t: OpenGeniText,
  machine: Pick<MachineView, "hasDisplay" | "allowScreenControl">,
): string {
  if (!machine.hasDisplay) return t("sandboxLabelModel.noScreen");
  return machine.allowScreenControl
    ? t("sandboxLabelModel.screenShared")
    : t("sandboxLabelModel.screenNotShared");
}

/**
 * Why a Connected Machine can't take a new chat right now, or null when it
 * can ({@link isMachineComputeSelectable}). A machine without a usable screen
 * (headless, or a locked Mac) still runs chats, so it is never "offline".
 */
export function machineUnavailableLabel(
  t: OpenGeniText,
  machine: Pick<MachineView, "state">,
): string | null {
  if (isMachineComputeSelectable(machine.state)) return null;
  if (machine.state === "offline") return t("sandboxLabelModel.offline");
  if (machine.state === "reconnecting") return t("sandboxLabelModel.reconnecting");
  return t("sandboxLabelModel.unavailable");
}

/**
 * What a person needs to pick a machine in "Runs on": why it can't be used,
 * or whether it's the computer they are on, what kind of computer it is, and
 * whether agents can use its screen. "macos/aarch64" stays in the Machines
 * page's tooltip.
 */
export function machineRunsOnMeta(
  t: OpenGeniText,
  machine: Pick<MachineView, "state" | "os" | "hasDisplay" | "allowScreenControl">,
  thisComputer = false,
): string {
  return (
    machineUnavailableLabel(t, machine) ??
    [
      thisComputer ? t("sandboxLabelModel.thisComputerName") : null,
      machine.os ? machinePlatformLabel(t, machine.os) : null,
      machineScreenLabel(t, machine),
    ]
      .filter(Boolean)
      .join(" · ")
  );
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

type NamedMachine = Pick<MachineView, "sandboxId" | "isSessionGroup" | "kind" | "name" | "scope">;

/**
 * Who can use a machine, only when another listed machine shows the same name.
 * A person's own machine and a workspace machine are often both called after
 * the same host ("build-box"); in a picker the scope is what tells them apart.
 */
export function machineNameTwinLabel(
  t: OpenGeniText,
  machine: NamedMachine,
  listed: readonly NamedMachine[],
): string | undefined {
  const name = machineDisplayName(t, machine);
  const twin = listed.some(
    (other) => other.sandboxId !== machine.sandboxId && machineDisplayName(t, other) === name,
  );
  return twin ? machineScopeLabel(t, machine.scope) : undefined;
}

/** The compute label a session timeline shows: the active machine, else the cloud box. */
export function sessionComputeLabel(
  t: OpenGeniText,
  machines: readonly Pick<MachineView, "active" | "isSessionGroup" | "kind" | "name">[],
): string {
  const active = machines.find((machine) => machine.active);
  return active ? machineDisplayName(t, active) : CLOUD_SANDBOX_LABEL(t);
}
