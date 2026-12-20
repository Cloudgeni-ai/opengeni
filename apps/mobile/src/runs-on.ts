import type { OpenGeniText } from "@opengeni/react/messages";
import { newChatDefaultMachine, type WorkspaceDefaultMachine } from "@opengeni/react/runs-on-model";
import { machineNameTwinLabel, machineUnavailableLabel } from "@opengeni/react/sandbox-label-model";
import { isMachineComputeSelectable } from "@opengeni/react/session";
import type { MachineView, SandboxBackend } from "@opengeni/sdk";

/**
 * Where a new chat runs, as the composer's "Runs on" holds it: the managed
 * sandbox, or one Connected Machine.
 */
export type RunsOn = { kind: "managed" } | { kind: "machine"; sandboxId: string };

/**
 * Where a new chat runs before the person picks, as the server places it and
 * the web composer shows it: the person's own default machine, then the
 * workspace default. Null means neither is set (the deployment default).
 */
export function defaultRunsOn(
  memberTarget: WorkspaceDefaultMachine | null | undefined,
  settings: Record<string, unknown> | undefined,
): RunsOn | null {
  const target = newChatDefaultMachine(memberTarget, settings);
  if (!target) return null;
  return target.kind === "machine"
    ? { kind: "machine", sandboxId: target.targetSandboxId }
    : { kind: "managed" };
}

/** A deployment that runs every chat on a Connected Machine offers no managed sandbox. */
export function managedSandboxOffered(backend: SandboxBackend | undefined): boolean {
  return backend !== "selfhosted";
}

/**
 * The create (and saved draft) fields for the person's own Runs on choice.
 * Nothing chosen sends nothing, so the server applies the same default the
 * menu shows. An explicit managed sandbox names the deployment's managed
 * backend, as the web composer does: without it the server would place the
 * chat on the default machine anyway.
 */
export function runsOnRequest(
  chosen: RunsOn | null,
  backend: SandboxBackend | undefined,
): { targetSandboxId?: string; sandboxBackend?: SandboxBackend } {
  if (!chosen) return {};
  if (chosen.kind === "machine") return { targetSandboxId: chosen.sandboxId };
  return backend && managedSandboxOffered(backend) ? { sandboxBackend: backend } : {};
}

/** The Runs on choice a saved draft's options name, or null when it follows the default. */
export function runsOnFromDraftOptions(options: {
  targetSandboxId?: string | null | undefined;
  sandboxBackend?: SandboxBackend | null | undefined;
}): RunsOn | null {
  if (options.targetSandboxId) return { kind: "machine", sandboxId: options.targetSandboxId };
  if (options.sandboxBackend && managedSandboxOffered(options.sandboxBackend)) {
    return { kind: "managed" };
  }
  return null;
}

export interface RunsOnRow {
  /** `managed`, or the machine's sandbox id. */
  id: string;
  title: string;
  on: boolean;
  disabled: boolean;
}

/** The "Runs on" submenu: its current value and its rows. */
export interface RunsOnMenuModel {
  value: string;
  rows: RunsOnRow[];
}

/**
 * Rows of the "Runs on" menu, labelled as the web composer labels them: a
 * machine that can run chats (online, without a usable screen, or without
 * screen-control consent) is plain and selectable; one that can't says why
 * ("Offline", "Reconnecting") and is disabled. A person's own machine and a
 * workspace machine with the same name say who can use them.
 */
export function runsOnMenu(
  t: OpenGeniText,
  input: {
    machines: readonly MachineView[];
    runsOn: RunsOn | null;
    backend: SandboxBackend | undefined;
  },
): RunsOnMenuModel {
  const { machines, runsOn } = input;
  const managedLabel = input.backend === "none" ? "No computer" : "Managed sandbox";
  const managed = managedSandboxOffered(input.backend);
  const rows: RunsOnRow[] = [];
  if (managed) {
    rows.push({
      id: "managed",
      title: managedLabel,
      on: runsOn === null || runsOn.kind === "managed",
      disabled: false,
    });
  }
  for (const machine of machines) {
    rows.push({
      id: machine.sandboxId,
      title: [
        machine.name,
        machineNameTwinLabel(t, machine, machines),
        machineUnavailableLabel(t, machine),
      ]
        .filter(Boolean)
        .join(" · "),
      on: runsOn?.kind === "machine" && runsOn.sandboxId === machine.sandboxId,
      disabled: !isMachineComputeSelectable(machine.state),
    });
  }
  const value =
    runsOn?.kind === "machine"
      ? (machines.find((machine) => machine.sandboxId === runsOn.sandboxId)?.name ??
        "Machine unavailable")
      : managed
        ? managedLabel
        : "Choose a machine";
  return { value, rows };
}

/**
 * Why Send is held for where the chat would run, or null. A chat whose
 * machine (chosen, or the default one) is offline is never sent somewhere
 * else: the composer says so and the person reconnects it or picks another
 * place in Runs on, as on the web.
 */
export function runsOnAttention(
  t: OpenGeniText,
  input: {
    machines: readonly MachineView[];
    /** False when the machine list couldn't be read: nothing is known about the machine. */
    machinesLoaded: boolean;
    runsOn: RunsOn | null;
  },
): string | null {
  const runsOn = input.runsOn;
  if (runsOn?.kind !== "machine") return null;
  const machine = input.machines.find((each) => each.sandboxId === runsOn.sandboxId);
  if (machine) {
    // Named, so the person can reconnect it or choose another place; the chat
    // is never sent somewhere else instead.
    return isMachineComputeSelectable(machine.state)
      ? null
      : t("lib.format.newChatMachineOffline", { machine: machine.name });
  }
  return input.machinesLoaded ? t("lib.format.newChatMachineUnavailable") : null;
}
