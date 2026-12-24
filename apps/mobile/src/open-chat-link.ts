import { Alert } from "react-native";
import {
  openGeniConsolePath,
  resolveOpenGeniLinkTarget,
  type OpenGeniLinkTarget,
} from "@opengeni/sdk";
import { router } from "expo-router";
import { appSessionPath } from "@/app-links";
import { viewerParamsForLink, viewerPath } from "@/artifacts";
import { openOnWeb } from "@/web-links";

/**
 * Open an Opengeni link from a chat's text (a message or a decision card): in
 * the app where it can show it, else on the web.
 */
export function openChatLink(
  target: OpenGeniLinkTarget,
  from: {
    client: Parameters<typeof resolveOpenGeniLinkTarget>[0];
    /** The chat the link stands in. */
    workspaceId: string;
    sessionId: string;
    /** The workspace the app shows, and its server's web address. */
    appWorkspaceId: string | null;
    webBaseUrl: string | null;
    title?: string | undefined;
    /** Heads the message when the link can't be opened. */
    failedTitle: string;
  },
): void {
  const open = (resolved: OpenGeniLinkTarget) => {
    // Another chat opens here in the app, in the workspace the link names (or this one).
    if (resolved.kind === "session") {
      router.push(
        appSessionPath(resolved.sessionId, resolved.workspaceId ?? from.workspaceId, null),
      );
      return;
    }
    // A meeting opens on the meeting screen, which shows the app's workspace;
    // a chat from another workspace opens it on the web, in that workspace.
    if (resolved.kind === "meeting") {
      const workspace = resolved.workspaceId ?? from.workspaceId;
      const path = openGeniConsolePath(resolved, workspace);
      if (workspace === from.appWorkspaceId) router.push(`/meeting/${resolved.recordingId}`);
      else if (from.webBaseUrl && path) openOnWeb(from.webBaseUrl, path);
      return;
    }
    // Artifacts, Sites and files open in the app's viewer, titled by the
    // card's name (a retained file's record has none).
    const viewer = viewerParamsForLink(resolved, from.workspaceId);
    if (viewer) router.push(viewerPath({ ...viewer, from: from.sessionId, title: from.title }));
  };
  void resolveOpenGeniLinkTarget(from.client, target, from.workspaceId, {
    sessionId: from.sessionId,
  })
    .then(open)
    .catch((error: unknown) =>
      Alert.alert(
        from.failedTitle,
        (error as { status?: unknown } | null)?.status === 404
          ? "It was deleted, or it isn't shared with you."
          : error instanceof Error
            ? error.message
            : String(error),
      ),
    );
}
