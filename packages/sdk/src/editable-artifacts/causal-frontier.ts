import { type EditableArtifactCausalFrontier } from "./types";

export function causalFrontiersEqual(
  left: EditableArtifactCausalFrontier,
  right: EditableArtifactCausalFrontier,
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.replicaId === right[index]?.replicaId && entry.counter === right[index]?.counter,
    )
  );
}
