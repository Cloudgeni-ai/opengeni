import { useContext } from "react";
import { SessionUiFeaturesContext } from "./session-ui-features";

/**
 * Whether the person's messages show a chip for each repository they
 * attached (`SessionUiFeatureOverrides.messageRepositories`): the host's
 * switch, else on except in the `embed` preset. Resolved here rather than in
 * the preset table, which every page loads.
 */
export function useMessageRepositoriesShown(): boolean {
  const surface = useContext(SessionUiFeaturesContext);
  return surface.messageRepositories ?? surface.preset !== "embed";
}
