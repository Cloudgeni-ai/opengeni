import type {
  PersistedEditableArtifactCausalEntry,
  PersistedEditableArtifactCausalFrontier,
} from "./types";

export function sameFrontier(
  left: PersistedEditableArtifactCausalFrontier,
  right: PersistedEditableArtifactCausalFrontier,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.replicaId === right[index]?.replicaId && entry.counter === right[index]?.counter,
    )
  );
}

export function causalCounter(
  frontier: PersistedEditableArtifactCausalFrontier,
  replicaId: string,
): number {
  return frontier.find((entry) => entry.replicaId === replicaId)?.counter ?? 0;
}

export function frontierDominates(
  candidate: PersistedEditableArtifactCausalFrontier,
  required: PersistedEditableArtifactCausalFrontier,
): boolean {
  return required.every((entry) => causalCounter(candidate, entry.replicaId) >= entry.counter);
}

export function mergeFrontier(
  frontier: PersistedEditableArtifactCausalFrontier,
  entry: PersistedEditableArtifactCausalEntry,
): PersistedEditableArtifactCausalFrontier {
  return mergeFrontiers(frontier, [entry]);
}

export function mergeFrontiers(
  ...frontiers: readonly PersistedEditableArtifactCausalFrontier[]
): PersistedEditableArtifactCausalFrontier {
  const counters = new Map<string, number>();
  for (const frontier of frontiers) {
    for (const entry of frontier) {
      counters.set(entry.replicaId, Math.max(counters.get(entry.replicaId) ?? 0, entry.counter));
    }
  }
  return Object.freeze(
    [...counters]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([replicaId, counter]) => Object.freeze({ replicaId, counter })),
  );
}

export function cloneFrontier(
  frontier: PersistedEditableArtifactCausalFrontier,
): PersistedEditableArtifactCausalFrontier {
  return Object.freeze(frontier.map((entry) => Object.freeze({ ...entry })));
}

export function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
