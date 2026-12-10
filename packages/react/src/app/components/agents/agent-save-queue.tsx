/**
 * One queue for the saves of an agent, shared by its page and its Settings.
 * Each part saves its own change where it is shown, against the agent's
 * version. Two of a person's own saves at once would otherwise send the same
 * version, and the second would fail as if someone else had changed the
 * agent, also when the first was made on the other page just before. The
 * queue runs them one after another, each against the newest version this
 * app has seen, so a real change by someone else is still refused.
 */
import { useCallback } from "react";
import type { Agent, UpdateAgentRequest } from "@opengeni/contracts";

import { useAppContext } from "../../app-context";

export type AgentChange = Omit<UpdateAgentRequest, "expectedVersion">;
type AgentSave = (change: AgentChange) => Promise<Agent>;
type AgentsClient = ReturnType<typeof useAppContext>["client"];
type Queue = { latest: number; tail: Promise<unknown> };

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
    queue = { latest: 0, tail: Promise.resolve() };
    byAgent.set(key, queue);
  }
  return queue;
}

/** Saves a change to the agent, after any save of it still on its way. */
export function useAgentSave(agent: Pick<Agent, "id" | "version">, workspaceId: string): AgentSave {
  const { client } = useAppContext();
  return useCallback<AgentSave>(
    (change) => {
      const queue = queueFor(client, workspaceId, agent.id);
      // The version shown counts too: a newer one read from the server.
      queue.latest = Math.max(queue.latest, agent.version);
      const done = queue.tail.then(() =>
        client
          .updateAgent(workspaceId, agent.id, { ...change, expectedVersion: queue.latest })
          .then((saved) => {
            queue.latest = Math.max(queue.latest, saved.version);
            return saved;
          }),
      );
      queue.tail = done.catch(() => undefined);
      return done;
    },
    [client, workspaceId, agent.id, agent.version],
  );
}
