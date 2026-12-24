import type { InteractionPlacement } from "@opengeni/contracts";
import type { z } from "zod";
import { DISCOVERY_MODEL_LIST_LIMIT, onOfflineMachine } from "./personal-computers";
import type { InteractionPlacementTransport } from "./placement";
import { InteractionExecutionResult } from "./schemas/browser-pages";
import { TERMINAL_LIFECYCLES } from "./schemas/browser-transfers";
import type { AgentMachine, DiscoveryOutput } from "./schemas/discovery";

export function filterDiscoveredSessions<
  T extends {
    lifecycle: string;
    associations: Array<{ sessionId: string }>;
  },
>(
  sessions: T[],
  sessionId: string,
  scope: "current_session" | "workspace",
  includeTerminal: boolean,
) {
  return sessions.filter(
    (session) =>
      (includeTerminal || !TERMINAL_LIFECYCLES.has(session.lifecycle)) &&
      (scope === "workspace" ||
        session.associations.some((association) => association.sessionId === sessionId)),
  );
}

/**
 * The person's Connected Machines this chat can use, as the person who started
 * the turn sees them: the one this chat runs on first, then online ones, then
 * by name. Undefined when they cannot be listed (no Connected Machines on this
 * deployment, or a failed read): a failed read must not fail the rest of the
 * discovery.
 */
export async function discoverMachines(
  transport: InteractionPlacementTransport,
  workspaceId: string,
  sessionId: string,
): Promise<Array<z.infer<typeof AgentMachine>> | undefined> {
  if (!transport.listMachines) return undefined;
  let listed: Awaited<ReturnType<NonNullable<InteractionPlacementTransport["listMachines"]>>>;
  try {
    listed = await transport.listMachines(workspaceId, { sessionId });
  } catch {
    return undefined;
  }
  return listed.machines
    .filter((machine) => machine.kind === "selfhosted" && !machine.isSessionGroup)
    .sort(
      (left, right) =>
        Number(right.active) - Number(left.active) ||
        Number(right.state === "online") - Number(left.state === "online") ||
        left.name.localeCompare(right.name),
    )
    .map((machine) => ({
      name: machine.name,
      os: machine.os,
      state: machine.state,
      hasDisplay: machine.hasDisplay,
      placement: { kind: "connected_machine" as const, sandboxId: machine.sandboxId },
      ...(machine.active ? { onThisMachine: true as const } : {}),
    }));
}

/** The most bytes a model caller's discovery result serializes to: its
 * structured records, its compact text (as escaped JSON) and the note, well
 * below the 1 MiB transport bound on one result; text past the model's inline
 * size is stored whole and read by offset (model-tool-result-store.ts). */
const DISCOVERY_MODEL_RESULT_BUDGET_BYTES = 768 * 1024;

/** Room kept for the content envelope and the note naming what was left out. */
const DISCOVERY_MODEL_ENVELOPE_BYTES = 1024;

/** Lifecycles of sessions that are not usable until repaired or restarted;
 * the model sees them after every usable one. */
const DISCOVERY_UNUSABLE_LIFECYCLES = new Set(["lost", "repair_required", "ended", "failed"]);

type DiscoveryOutputValue = z.input<typeof DiscoveryOutput>;

type DiscoveredSession = { lifecycle: string; lastUsedAt: string; associations: unknown[] };

/** This session's own sessions first, then usable ones, each most recently used first. */
function discoveryRank(
  sessions: readonly DiscoveredSession[],
  sessionId: string,
): DiscoveredSession[] {
  const own = (session: DiscoveredSession) =>
    session.associations.some(
      (association) => (association as { sessionId?: unknown }).sessionId === sessionId,
    );
  return [...sessions].sort(
    (left, right) =>
      Number(own(right)) - Number(own(left)) ||
      Number(DISCOVERY_UNUSABLE_LIFECYCLES.has(left.lifecycle)) -
        Number(DISCOVERY_UNUSABLE_LIFECYCLES.has(right.lifecycle)) ||
      right.lastUsedAt.localeCompare(left.lastUsedAt),
  );
}

type DiscoveryListKind =
  | "attachedBrowsers"
  | "browsers"
  | "computers"
  | "identities"
  | "attachedBrowserBridges";

/** The order each kind gets its next record in while the budget lasts. */
const DISCOVERY_LIST_KINDS: readonly DiscoveryListKind[] = [
  "attachedBrowsers",
  "browsers",
  "computers",
  "identities",
  "attachedBrowserBridges",
];

const DISCOVERY_LIST_NAMES: Record<DiscoveryListKind, string> = {
  attachedBrowsers: "attached Chrome profiles",
  browsers: "BrowserSessions",
  computers: "ComputerSessions",
  identities: "browser identities",
  attachedBrowserBridges: "attached browser bridges",
};

/** A model caller's discovery, bounded in bytes by construction: at most
 * DISCOVERY_MODEL_LIST_LIMIT sessions and identities of each kind, most
 * relevant first, taken in turn from each kind while the whole result stays
 * within DISCOVERY_MODEL_RESULT_BUDGET_BYTES, and a note naming how many were
 * left out. Each session keeps only its association with this agent session
 * (up to 1,000 associations each are megabytes across a workspace); the
 * records stay valid contract records. A Code Mode program still receives
 * every complete record. */
export function modelDiscoverySelection(
  output: DiscoveryOutputValue,
  sessionId: string,
): InteractionExecutionResult<DiscoveryOutputValue> | DiscoveryOutputValue {
  const ownAssociationOnly = (session: DiscoveredSession): DiscoveredSession => ({
    ...session,
    associations: session.associations
      .filter((association) => (association as { sessionId?: unknown }).sessionId === sessionId)
      .slice(0, 1),
  });
  // Sessions on a machine that is offline or no longer usable are not the
  // person's computers to offer; the machines list shows what is.
  const usable = <T extends { placement: z.infer<typeof InteractionPlacement> }>(
    sessions: readonly T[],
  ) => sessions.filter((session) => !onOfflineMachine(session.placement, output.machines));
  const usableBrowsers = usable(output.browsers);
  const usableComputers = usable(output.computers);
  const leftOnOfflineMachines =
    output.browsers.length -
    usableBrowsers.length +
    (output.computers.length - usableComputers.length);
  const ranked: Record<DiscoveryListKind, unknown[]> = {
    browsers: discoveryRank(usableBrowsers as DiscoveredSession[], sessionId).map(
      ownAssociationOnly,
    ),
    computers: discoveryRank(usableComputers as DiscoveredSession[], sessionId).map(
      ownAssociationOnly,
    ),
    identities: [...output.identities].sort((left, right) =>
      String(right.updatedAt).localeCompare(String(left.updatedAt)),
    ),
    attachedBrowsers: output.attachedBrowsers,
    attachedBrowserBridges: output.attachedBrowserBridges,
  };
  const empty = {
    ...output,
    // The person's machines are few; they always come first and whole.
    ...(output.machines ? { machines: output.machines.slice(0, DISCOVERY_MODEL_LIST_LIMIT) } : {}),
    browsers: [],
    computers: [],
    identities: [],
    attachedBrowsers: [],
    attachedBrowserBridges: [],
  };
  const compact = (value: DiscoveryOutputValue) =>
    compactDiscoveryForModel(value as z.infer<typeof DiscoveryOutput>, sessionId);
  const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  // The compact text travels as a JSON string, so its quotes are escaped.
  const textBytes = (value: unknown) => jsonBytes(JSON.stringify(value));
  let used = jsonBytes(empty) + textBytes(compact(empty)) + DISCOVERY_MODEL_ENVELOPE_BYTES;
  const selected: Record<DiscoveryListKind, unknown[]> = {
    browsers: [],
    computers: [],
    identities: [],
    attachedBrowsers: [],
    attachedBrowserBridges: [],
  };
  const open = new Set(DISCOVERY_LIST_KINDS);
  for (let index = 0; open.size > 0; index += 1) {
    for (const kind of DISCOVERY_LIST_KINDS) {
      // Attached profiles and bridges are the person's own few; only the
      // byte budget bounds them.
      const limited = kind !== "attachedBrowsers" && kind !== "attachedBrowserBridges";
      const record =
        open.has(kind) && (!limited || index < DISCOVERY_MODEL_LIST_LIMIT)
          ? ranked[kind][index]
          : undefined;
      if (record === undefined) {
        open.delete(kind);
        continue;
      }
      const compactRecord = (compact({ ...empty, [kind]: [record] }) as Record<string, unknown[]>)[
        kind
      ]![0];
      // Two separators, one in each serialized list.
      const cost = jsonBytes(record) + textBytes(compactRecord) + 2;
      if (used + cost > DISCOVERY_MODEL_RESULT_BUDGET_BYTES) {
        open.delete(kind);
        continue;
      }
      used += cost;
      selected[kind].push(record);
    }
  }
  const selection = {
    ...output,
    ...(empty.machines ? { machines: empty.machines } : {}),
    browsers: selected.browsers as DiscoveryOutputValue["browsers"],
    computers: selected.computers as DiscoveryOutputValue["computers"],
    identities: selected.identities as DiscoveryOutputValue["identities"],
    attachedBrowsers: selected.attachedBrowsers as DiscoveryOutputValue["attachedBrowsers"],
    attachedBrowserBridges:
      selected.attachedBrowserBridges as DiscoveryOutputValue["attachedBrowserBridges"],
  };
  const omitted = DISCOVERY_LIST_KINDS.filter(
    (kind) => selected[kind].length < ranked[kind].length,
  );
  const notes: Array<{ type: "text"; text: string }> = [];
  if (omitted.length > 0) {
    const shown = omitted
      .map(
        (kind) =>
          `${selected[kind].length} of ${ranked[kind].length} ${DISCOVERY_LIST_NAMES[kind]}`,
      )
      .join(", ");
    notes.push({
      type: "text",
      text: `Listed ${shown}: this session's own first, then usable ones, most recently used first. Reuse one by its id. A Code Mode program calling interaction.discover receives every record.`,
    });
  }
  if (leftOnOfflineMachines > 0)
    notes.push({
      type: "text",
      text: `Left out ${leftOnOfflineMachines} browser and computer sessions on offline machines. machines lists the person's computers this chat can use; open one with computer_open or browser_open and its placement.`,
    });
  return notes.length > 0 ? new InteractionExecutionResult(selection, notes) : selection;
}

/** The model's view of a discovery: what it needs to pick a session or
 * identity to reuse. Account and workspace ids, controller bindings,
 * timestamps other than last use, association history and empty optional
 * fields stay out; capabilities are reduced to the ones a session lacks, as
 * for attached profiles. */
export function compactDiscoveryForModel(
  output: z.infer<typeof DiscoveryOutput>,
  sessionId: string,
): Record<string, unknown> {
  const own = (associations: ReadonlyArray<{ sessionId: string }>) =>
    associations.some((association) => association.sessionId === sessionId)
      ? { thisSession: true }
      : {};
  const unsupported = (capabilities: Record<string, boolean | undefined> | null) => {
    const lacking = Object.entries(capabilities ?? {})
      .filter(([, supported]) => supported === false)
      .map(([capability]) => capability);
    return lacking.length > 0 ? { unsupported: lacking } : {};
  };
  const present = <K extends string, V>(key: K, value: V | null) =>
    value === null ? {} : ({ [key]: value } as Record<K, V>);
  return {
    browserRevision: output.browserRevision,
    computerRevision: output.computerRevision,
    identityRevision: output.identityRevision,
    attachedBrowserRevision: output.attachedBrowserRevision,
    ...(output.machines ? { machines: output.machines } : {}),
    browsers: output.browsers.map((browser) => ({
      id: browser.id,
      name: browser.name,
      lifecycle: browser.lifecycle,
      placement: browser.placement,
      engine: browser.engine,
      headless: browser.headless,
      ...present("identityId", browser.identityId),
      ...present("networkRouteId", browser.networkRouteId),
      ...present("linkedComputerSessionId", browser.linkedComputerSessionId),
      ...present("failureCode", browser.failureCode),
      lastUsedAt: browser.lastUsedAt,
      ...own(browser.associations),
      ...unsupported(browser.capabilities),
    })),
    computers: output.computers.map((computer) => ({
      id: computer.id,
      name: computer.name,
      lifecycle: computer.lifecycle,
      placement: computer.placement,
      ...present("platform", computer.platform),
      ...present("failureCode", computer.failureCode),
      lastUsedAt: computer.lastUsedAt,
      ...own(computer.associations),
      ...unsupported(computer.capabilities),
    })),
    identities: output.identities.map((identity) => ({
      id: identity.id,
      name: identity.name,
      status: identity.status,
      ...present("opensOn", identity.opensOn),
      updatedAt: identity.updatedAt,
    })),
    attachedBrowserBridges: output.attachedBrowserBridges,
    attachedBrowsers: output.attachedBrowsers,
  };
}
