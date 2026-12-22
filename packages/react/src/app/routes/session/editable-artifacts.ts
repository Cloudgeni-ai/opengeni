import { useCallback, useEffect, useRef, useState } from "react";
import { useAppContext } from "../../app-context";
import type {
  SessionEditableArtifactSummary,
  SessionEditableArtifactsStatus,
} from "../../components/session/editable-artifacts-workspace";

export function useSessionEditableArtifactSummaries(input: {
  workspaceId: string;
  sessionId: string;
  /** Null while the chat's history is loading: nothing is read yet. */
  refreshSequence: number | null;
}): Readonly<{
  artifacts: readonly SessionEditableArtifactSummary[];
  status: SessionEditableArtifactsStatus;
  retry: () => void;
  applyPin: (kind: SessionEditableArtifactSummary["modality"], id: string, pinned: boolean) => void;
}> {
  const context = useAppContext();
  const authorityKey = `${input.workspaceId}:${input.sessionId}:${context.accessKeyVersion}`;
  const [retrySequence, setRetrySequence] = useState(0);
  // One discovery at a time per view. A refresh asked for while one is in
  // flight runs once after it, so a busy chat never stacks overlapping reads.
  const discovery = useRef<{
    key: string;
    client: typeof context.client;
    retrySequence: number;
    running: boolean;
    again: boolean;
  } | null>(null);
  const [loaded, setLoaded] = useState<{
    key: string;
    client: typeof context.client;
    status: SessionEditableArtifactsStatus;
    artifacts: readonly SessionEditableArtifactSummary[];
  } | null>(null);

  useEffect(
    () => () => {
      discovery.current = null;
    },
    [],
  );

  useEffect(() => {
    if (input.refreshSequence === null) return;
    if (
      discovery.current?.key !== authorityKey ||
      discovery.current.client !== context.client ||
      discovery.current.retrySequence !== retrySequence
    )
      discovery.current = {
        key: authorityKey,
        client: context.client,
        retrySequence,
        running: false,
        again: false,
      };
    const run = discovery.current;
    setLoaded((previous) =>
      previous?.key === authorityKey &&
      previous.client === context.client &&
      previous.status === "ready"
        ? previous
        : {
            key: authorityKey,
            client: context.client,
            status: "loading",
            artifacts:
              previous?.key === authorityKey && previous.client === context.client
                ? previous.artifacts
                : [],
          },
    );
    if (run.running) {
      run.again = true;
      return;
    }
    const workspaceId = input.workspaceId;
    const sessionId = input.sessionId;
    const client = context.client;
    // The stale-result fence is sufficient for this bounded metadata GET.
    // Aborting Chrome fetch during React StrictMode cleanup surfaced an
    // unhandled AbortError from the SDK/fetch boundary on every mount.
    const live = () => discovery.current === run;
    const previousArtifacts = (previous: typeof loaded) =>
      previous?.key === authorityKey && previous.client === client ? previous.artifacts : [];
    const start = () => {
      run.running = true;
      run.again = false;
      void import("../../lib/session-artifact-discovery")
        .then(async ({ discoverSessionArtifacts }) => {
          const reconcile = await discoverSessionArtifacts(workspaceId, sessionId, live, client);
          if (live())
            setLoaded((previous) => ({
              key: authorityKey,
              client,
              ...reconcile(previousArtifacts(previous)),
            }));
        })
        .catch(() => {
          if (!live()) return;
          setLoaded((previous) => ({
            key: authorityKey,
            client,
            status: "error",
            artifacts: previousArtifacts(previous),
          }));
        })
        .finally(() => {
          run.running = false;
          if (run.again && live()) start();
        });
    };
    start();
  }, [
    authorityKey,
    context.client,
    input.refreshSequence,
    input.sessionId,
    input.workspaceId,
    retrySequence,
  ]);

  const retry = useCallback(() => setRetrySequence((value) => value + 1), []);
  const applyPin = useCallback(
    (kind: SessionEditableArtifactSummary["modality"], id: string, pinned: boolean) => {
      setLoaded((previous) => {
        if (previous?.key !== authorityKey || previous.client !== context.client) return previous;
        return {
          ...previous,
          artifacts: previous.artifacts.map((artifact) =>
            artifact.modality === kind && artifact.id === id && artifact.catalogItem
              ? { ...artifact, catalogItem: { ...artifact.catalogItem, pinned } }
              : artifact,
          ),
        };
      });
    },
    [authorityKey, context.client],
  );
  return loaded?.key === authorityKey && loaded.client === context.client
    ? { artifacts: loaded.artifacts, status: loaded.status, retry, applyPin }
    : { artifacts: [], status: "loading", retry, applyPin };
}
