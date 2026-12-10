/**
 * One queue for the saves of an agent, shared by its page and its Settings.
 * Each part saves its own change where it is shown, against the agent's
 * version. Two of a person's own saves at once would otherwise send the same
 * version, and the second would fail as if someone else had changed the
 * agent, also when the first was made on the other page just before. The
 * queue runs them one after another, each against the newest agent this app
 * has seen, so a real change by someone else is still refused.
 *
 * A list (repositories, Skills, Can use) is changed as an edit of the newest
 * saved list, made when its save runs: a page opened before an earlier save
 * returned shows the list as it was, and a whole list built from that would
 * undo the earlier save. Pages show the newest agent too (`useNewestAgent`).
 */
import { useCallback, useSyncExternalStore } from "react";
import type { Agent, UpdateAgentRequest } from "@opengeni/contracts";

import { useAppContext } from "../../app-context";

export type AgentChange = Omit<UpdateAgentRequest, "expectedVersion">;
/** A change, or one made from the newest saved agent when its save runs. */
export type AgentChangeOf = AgentChange | ((current: Agent) => AgentChange);
type AgentSave = (change: AgentChangeOf) => Promise<Agent>;
type AgentsClient = ReturnType<typeof useAppContext>["client"];
type Queue = { newest: Agent | null; tail: Promise<unknown>; listeners: Set<() => void> };

// Per client, so separate apps on one page (embedding) never share one.
const queues = new WeakMap<AgentsClient, Map<string, Queue>>();

function queueFor(client: AgentsClient, workspaceId: string, agentId: string): Queue {
  let byAgent = queues.get(client);
  if (!byAgent) {
    byAgent = new Map();
    queues.set(client, byAgent);
  }
  const key = `${workspaceId}:${agentId}`;
  let queue = byAgent.get(key);
  if (!queue) {
    queue = { newest: null, tail: Promise.resolve(), listeners: new Set() };
    byAgent.set(key, queue);
  }
  return queue;
}

/** Keep `agent` unless this app has seen a newer one, and tell the pages. */
function remember(queue: Queue, agent: Agent): void {
  if (queue.newest === agent || (queue.newest && queue.newest.version > agent.version)) return;
  queue.newest = agent;
  for (const listener of queue.listeners) listener();
}

/** Saves a change to the agent, after any save of it still on its way. */
export function useAgentSave(agent: Agent, workspaceId: string): AgentSave {
  const { client } = useAppContext();
  return useCallback<AgentSave>(
    (change) => {
      const queue = queueFor(client, workspaceId, agent.id);
      // The agent shown counts too: a newer one read from the server.
      remember(queue, agent);
      const done = queue.tail.then(() => {
        const current = queue.newest ?? agent;
        const body = typeof change === "function" ? change(current) : change;
        return client
          .updateAgent(workspaceId, agent.id, { ...body, expectedVersion: current.version })
          .then((saved) => {
            remember(queue, saved);
            return saved;
          });
      });
      queue.tail = done.catch(() => undefined);
      return done;
    },
    [client, workspaceId, agent],
  );
}

/**
 * The agent to show: `agent` as read, or the newer one a save of it returned,
 * also when that save was made on another page or before this one opened.
 */
export function useNewestAgent<T extends Agent | null | undefined>(
  agent: T,
  workspaceId: string,
): T | Agent {
  const { client } = useAppContext();
  const queue = agent ? queueFor(client, workspaceId, agent.id) : null;
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!queue) return () => undefined;
      queue.listeners.add(listener);
      return () => void queue.listeners.delete(listener);
    },
    [queue],
  );
  const newest = useSyncExternalStore(
    subscribe,
    () => queue?.newest ?? null,
    () => null,
  );
  return agent && newest && newest.version > agent.version ? newest : agent;
}
