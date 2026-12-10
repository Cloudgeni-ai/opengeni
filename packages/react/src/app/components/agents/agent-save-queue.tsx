/**
 * One queue for the saves on an agent's page and Settings. Each part saves
 * its own change where it is shown, against the agent's version. Two of a
 * person's own saves at once would otherwise send the same version, and the
 * second would fail as if someone else had changed the agent. The queue runs
 * them one after another, each against the version the last one returned,
 * so a real change by someone else is still refused.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import type { Agent, UpdateAgentRequest } from "@opengeni/contracts";

import { useAppContext } from "../../app-context";

export type AgentChange = Omit<UpdateAgentRequest, "expectedVersion">;
type AgentSave = (change: AgentChange) => Promise<Agent>;

const AgentSaveQueueContext = createContext<AgentSave | null>(null);

/** Runs every save of this agent below it in turn. */
export function AgentSaveQueue({
  agent,
  workspaceId,
  children,
}: {
  agent: Pick<Agent, "id" | "version">;
  workspaceId: string;
  children: ReactNode;
}) {
  const { client } = useAppContext();
  // Per agent: going straight to another agent's page starts afresh.
  const state = useRef({
    agentId: agent.id,
    latest: agent.version,
    tail: Promise.resolve() as Promise<unknown>,
  });
  if (state.current.agentId !== agent.id) {
    state.current = { agentId: agent.id, latest: agent.version, tail: Promise.resolve() };
  }
  useEffect(() => {
    // A newer version read from the server, such as after a reload.
    if (state.current.agentId === agent.id) {
      state.current.latest = Math.max(state.current.latest, agent.version);
    }
  }, [agent.id, agent.version]);
  const save = useCallback<AgentSave>(
    (change) => {
      const queue = state.current;
      const run = queue.tail.then(() =>
        client.updateAgent(workspaceId, agent.id, { ...change, expectedVersion: queue.latest }),
      );
      const done = run.then((saved) => {
        queue.latest = Math.max(queue.latest, saved.version);
        return saved;
      });
      queue.tail = done.catch(() => undefined);
      return done;
    },
    [client, workspaceId, agent.id],
  );
  const value = useMemo(() => save, [save]);
  return <AgentSaveQueueContext.Provider value={value}>{children}</AgentSaveQueueContext.Provider>;
}

/**
 * Saves a change to the agent: through the page's queue when there is one,
 * otherwise straight away against the version shown.
 */
export function useAgentSave(agent: Pick<Agent, "id" | "version">, workspaceId: string): AgentSave {
  const { client } = useAppContext();
  const queue = useContext(AgentSaveQueueContext);
  return useCallback<AgentSave>(
    (change) =>
      queue
        ? queue(change)
        : client.updateAgent(workspaceId, agent.id, { ...change, expectedVersion: agent.version }),
    [queue, client, workspaceId, agent.id, agent.version],
  );
}
