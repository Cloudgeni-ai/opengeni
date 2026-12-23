import { add } from "../add-tool";
import { agentAttachedInventory } from "../attached-profiles";
import type { InteractionToolContext } from "../context";
import {
  compactDiscoveryForModel,
  discoverMachines,
  filterDiscoveredSessions,
  modelDiscoverySelection,
} from "../discovery";
import { readCurrentMachineSandboxId } from "../placement";
import { DiscoveryInput, DiscoveryOutput } from "../schemas/discovery";

/** Lists the browsers, computers and machines this chat can use. */
export function addDiscoveryTool(tools: InteractionToolContext): void {
  add(tools, {
    name: "interaction_discover",
    codemodePath: ["interaction", "discover"],
    title: "Discover browsers and computers",
    description: `Discover browsers and computers. To use the user's existing/current/personal Chrome, call browser_open with placement={kind:'attached_device'} directly; use scope=attached_browsers only to pick a specific Chrome profile. If none is connected, browser_open shows the person the setup card. That scope reads only Chrome profiles and extension bridges, avoiding unrelated sessions and saved identities. The default current_session scope lists this agent session's BrowserSessions and ComputerSessions. Use scope=workspace only for reusable identities or peer/child resources; that inventory can be large. An attachedBrowserBridge only means the machine is ready for the extension; only attachedBrowsers are real user Chrome profiles/tabs. Leave includeTerminal=false unless ended history is specifically required.`,
    input: DiscoveryInput,
    output: DiscoveryOutput,
    readOnly: true,
    idempotent: true,
    modelText: (output, context) =>
      context.caller.kind === "model"
        ? JSON.stringify(compactDiscoveryForModel(output, tools.input.sessionId))
        : JSON.stringify(output),
    execute: async (value, context) => {
      const scope = value.scope ?? "current_session";
      if (scope === "attached_browsers") {
        const [attached, thisMachine] = await Promise.all([
          tools.input.transport.listAttachedBrowsers(tools.input.workspaceId, {
            includeDisconnected: value.includeDisconnectedDevices ?? false,
          }),
          readCurrentMachineSandboxId(
            tools.input.transport,
            tools.input.workspaceId,
            tools.input.sessionId,
          ),
        ]);
        // Each inventory uses the same workspace interaction revision. Empty arrays
        // here are outside this scope, not evidence that the workspace has no sessions.
        return {
          browserRevision: attached.revision,
          computerRevision: attached.revision,
          identityRevision: attached.revision,
          attachedBrowserRevision: attached.revision,
          browsers: [],
          computers: [],
          identities: [],
          ...agentAttachedInventory(attached, thisMachine),
        };
      }
      // Narrow in SQL: a workspace can retain thousands of ended sessions, and
      // current_session discovery only ever returns this session's own.
      const listFilter = {
        ...(scope === "current_session" ? { associatedSessionId: tools.input.sessionId } : {}),
        ...((value.includeTerminal ?? false) ? {} : { includeTerminal: false }),
      };
      const [browsers, computers, identities, attached, thisMachine, machines] = await Promise.all([
        tools.input.transport.listBrowserSessions(tools.input.workspaceId, listFilter),
        tools.input.transport.listComputerSessions(tools.input.workspaceId, listFilter),
        tools.input.transport.listBrowserIdentities(tools.input.workspaceId, {
          includeArchived: value.includeArchivedIdentities ?? false,
        }),
        tools.input.transport.listAttachedBrowsers(tools.input.workspaceId, {
          includeDisconnected: value.includeDisconnectedDevices ?? false,
        }),
        scope === "workspace"
          ? readCurrentMachineSandboxId(
              tools.input.transport,
              tools.input.workspaceId,
              tools.input.sessionId,
            )
          : null,
        discoverMachines(tools.input.transport, tools.input.workspaceId, tools.input.sessionId),
      ]);
      const discovered = {
        browserRevision: browsers.revision,
        computerRevision: computers.revision,
        identityRevision: identities.revision,
        attachedBrowserRevision: attached.revision,
        ...(machines ? { machines } : {}),
        browsers: filterDiscoveredSessions(
          browsers.sessions,
          tools.input.sessionId,
          scope,
          value.includeTerminal ?? false,
        ),
        computers: filterDiscoveredSessions(
          computers.sessions,
          tools.input.sessionId,
          scope,
          value.includeTerminal ?? false,
        ),
        identities: scope === "workspace" ? identities.identities : [],
        ...(scope === "workspace"
          ? agentAttachedInventory(attached, thisMachine)
          : { attachedBrowserBridges: [], attachedBrowsers: [] }),
      };
      // Code Mode programs receive every record. The model receives the most
      // relevant ones within a byte budget, so its result never needs a spill.
      return context.caller.kind === "model"
        ? modelDiscoverySelection(discovered, tools.input.sessionId)
        : discovered;
    },
  });
}
