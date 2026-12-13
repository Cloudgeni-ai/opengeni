/**
 * The desktop app's screenshot shortcut while this page records a meeting:
 * the window goes to the meeting at the moment the shortcut was pressed.
 * What the meeting doesn't take goes on to the host's chats, when it has
 * them; otherwise this says what happened. The recorder provider mounts it
 * only inside a desktop app that has the shortcut, in its own chunk, so
 * pages in a browser load none of it.
 */
import type { DesktopAppShot } from "@opengeni/sdk/desktop-bridge";
import { getDesktopBridge } from "@opengeni/sdk/desktop-bridge";
import { useContext, useEffect, useRef } from "react";
import {
  APP_SHOT_ORDER,
  handleDesktopAppShots,
  hasDesktopAppShotHandler,
  passDesktopAppShot,
} from "../lib/desktop-app-shots";
import { MessagesContext } from "../messages/context";
import { OpenGeniContext } from "../session-context";

export default function DesktopMeetingShots({
  recordingAt,
  client,
}: {
  /** The meeting this page recorded at a moment, if any. */
  recordingAt: (at: number) => { recordingId: string; workspaceId: string } | null;
  /** The host's SDK client; the provider's session client otherwise. */
  client: object | undefined;
}) {
  const sessionClient = useContext(OpenGeniContext)?.client;
  const base = client ?? sessionClient;
  // The host's words; English (loaded with the capture code) without a provider.
  const msg = useContext(MessagesContext)?.text ?? null;
  const latest = useRef({ recordingAt, base, msg });
  useEffect(() => {
    latest.current = { recordingAt, base, msg };
  });
  useEffect(() => {
    const bridge = getDesktopBridge()?.appShots;
    if (!bridge) return;
    const load = () => import("./desktop-meeting-shots");
    // A chat to send a capture to instead, when the host has one.
    const chat = () =>
      hasDesktopAppShotHandler(APP_SHOT_ORDER.meeting)
        ? (shot: DesktopAppShot) => passDesktopAppShot({ ok: true, shot }, APP_SHOT_ORDER.meeting)
        : null;
    const stopCaptures = handleDesktopAppShots(APP_SHOT_ORDER.meeting, (result, next) => {
      const current = latest.current;
      if (result.ok && result.meeting) {
        // The meeting recording when the shortcut was pressed, even if it has
        // stopped since: never one started while the window was being read.
        const meeting = current.recordingAt(Date.parse(result.shot.capturedAt));
        const { meeting: taken, ...unpinned } = result;
        if (meeting && current.base) {
          const sdkClient = current.base;
          void load().then(({ addShotToMeeting }) =>
            addShotToMeeting({
              base: sdkClient,
              bridge,
              shot: result.shot,
              meeting,
              positionMilliseconds: taken.positionMilliseconds,
              toChat: chat(),
              msg: current.msg,
            }),
          );
          return;
        }
        // The app saw a recording this page didn't.
        const inChat = next(unpinned);
        bridge.meetingImage?.({
          kind: "failed",
          message: "This window wasn't recording that meeting.",
          toChat: inChat,
        });
        if (!inChat) {
          void load().then(({ explainUnhandledShot }) =>
            explainUnhandledShot(bridge, unpinned, current.msg),
          );
        }
        return;
      }
      if (next(result)) return;
      void load().then(({ explainUnhandledShot }) =>
        explainUnhandledShot(bridge, result, current.msg),
      );
    });
    const stopMoves = bridge.onSendToChat?.((imageId) => {
      const toChat = chat();
      const { base: sdkClient, msg: text } = latest.current;
      if (!toChat || !sdkClient) return;
      void load().then(({ moveShotToChat }) => moveShotToChat(sdkClient, imageId, toChat, text));
    });
    return () => {
      stopCaptures();
      stopMoves?.();
    };
  }, []);
  return null;
}
