import type {
  OpenGeniClient,
  WorkspaceInstructionPolicyHead,
  WorkspaceStateResponse,
} from "@opengeni/sdk";
import type { ChatClient } from "@opengeni/sdk";
import { useCallback, useEffect, useRef, useState } from "react";

type WorkspaceStateClient = Pick<ChatClient<OpenGeniClient>, "getWorkspaceState">;

type WorkspaceStateLoad = {
  client: WorkspaceStateClient;
  workspaceId: string;
  attemptId: string | undefined;
  state: WorkspaceStateResponse | null;
  error: Error | null;
  loading: boolean;
};

export function useWorkspaceStateInventory(
  client: WorkspaceStateClient,
  workspaceId: string,
  attemptId?: string,
): Omit<WorkspaceStateLoad, "client" | "workspaceId" | "attemptId"> & {
  reload: () => Promise<void>;
  acceptInstructionHead: (head: WorkspaceInstructionPolicyHead) => void;
} {
  const generation = useRef(0);
  const currentScope = useRef({ client, workspaceId, attemptId });
  currentScope.current = { client, workspaceId, attemptId };
  const [result, setResult] = useState<WorkspaceStateLoad>(() => ({
    client,
    workspaceId,
    attemptId,
    state: null,
    error: null,
    loading: true,
  }));

  const reload = useCallback(async () => {
    const requestGeneration = ++generation.current;
    setResult((previous) => ({
      client,
      workspaceId,
      attemptId,
      state:
        previous.client === client &&
        previous.workspaceId === workspaceId &&
        previous.attemptId === attemptId
          ? previous.state
          : null,
      error: null,
      loading: true,
    }));
    try {
      const state = await client.getWorkspaceState(workspaceId, { attemptId });
      if (generation.current !== requestGeneration) return;
      setResult({ client, workspaceId, attemptId, state, error: null, loading: false });
    } catch (loadError) {
      if (generation.current !== requestGeneration) return;
      setResult((previous) => ({
        client,
        workspaceId,
        attemptId,
        state:
          previous.client === client &&
          previous.workspaceId === workspaceId &&
          previous.attemptId === attemptId
            ? previous.state
            : null,
        error: loadError instanceof Error ? loadError : new Error(String(loadError)),
        loading: false,
      }));
    }
  }, [attemptId, client, workspaceId]);

  const acceptInstructionHead = useCallback(
    (head: WorkspaceInstructionPolicyHead) => {
      if (
        head.workspaceId !== workspaceId ||
        currentScope.current.client !== client ||
        currentScope.current.workspaceId !== workspaceId ||
        currentScope.current.attemptId !== attemptId
      )
        return;
      // A refresh started before activation must not restore its old snapshot.
      generation.current += 1;
      setResult((previous) => {
        if (
          previous.client !== client ||
          previous.workspaceId !== workspaceId ||
          previous.attemptId !== attemptId ||
          !previous.state
        )
          return previous;
        const sameTarget = (
          candidate:
            | WorkspaceInstructionPolicyHead
            | WorkspaceStateResponse["policy"]["activeHeads"][number],
        ) =>
          candidate.kind === head.kind &&
          candidate.scope === head.scope &&
          candidate.roleKey === head.roleKey;
        const current = previous.state.policy.activeHeads.find(sameTarget);
        if (current && current.activationVersion > head.activationVersion) return previous;
        return {
          ...previous,
          loading: false,
          error: null,
          state: {
            ...previous.state,
            policy: {
              ...previous.state.policy,
              activeHeads: [
                ...previous.state.policy.activeHeads.filter((candidate) => !sameTarget(candidate)),
                head,
              ],
            },
          },
        };
      });
    },
    [attemptId, client, workspaceId],
  );

  useEffect(() => {
    void reload();
    return () => {
      generation.current += 1;
    };
  }, [reload]);

  if (
    result.client !== client ||
    result.workspaceId !== workspaceId ||
    result.attemptId !== attemptId
  ) {
    return { state: null, error: null, loading: true, reload, acceptInstructionHead };
  }
  return {
    state: result.state,
    error: result.error,
    loading: result.loading,
    reload,
    acceptInstructionHead,
  };
}
