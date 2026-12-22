// The sessions index: the centered "Start a session" composer. The form is
// organised top-down — (A) message + model/tools/repos pills → (B) WHERE SHOULD
// THIS RUN? (when machines exist) → (C) rig or machine fields.
// Goals are set by the agent (or later surfaces), not at create.
//
// "Where should this run?" is a first-class segmented control with two kinds:
// Managed Sandbox (ephemeral, platform-owned — clones repos, injects env) vs
// Connected Machine (a user-owned enrolled machine — its own checkout & git
// auth, a working folder, no clone, no env injection). The kind gates the band
// below it; invalid states ("clone my repo onto a machine") are unreachable by
// construction.
//
// The Connected Machine path is opt-in when the deployment owns a managed
// sandbox. On a selfhosted-primary deployment it is the only truthful default:
// the composer selects an online machine and remains blocked when none exists.
import { useAppContext } from "../app-context";
import { type ComposerLaunchSearch, EMPTY_COMPOSER_LAUNCH } from "../lib/composer-launch";
import { useForgetLastSession } from "../lib/last-session-memory";
import { SessionsIndexRouteContent } from "./sessions-index/new-chat";

export function SessionsIndexRoute({
  workspaceId,
  launch = EMPTY_COMPOSER_LAUNCH,
}: {
  workspaceId: string;
  launch?: ComposerLaunchSearch | undefined;
}) {
  const { accessKeyVersion, accessContext } = useAppContext();
  useForgetLastSession(accessContext.subjectId, workspaceId);
  return (
    <SessionsIndexRouteContent
      key={`${workspaceId}:${accessKeyVersion}`}
      workspaceId={workspaceId}
      launch={launch}
    />
  );
}
