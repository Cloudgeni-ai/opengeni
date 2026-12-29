import { resolveWorkspaceBusySend } from "@opengeni/contracts/workspace-busy-send";
import { useOpenGeniNativeSession } from "@opengeni/react-native";
import { useAccount } from "@/account";

/**
 * The app's live chat, set up as the web console sets up its own:
 *
 * - Send while the agent works follows the chat's workspace setting ("Send
 *   while the agent works": queue it, or have the agent read it at once), and
 *   the other choice is always offered beside Send.
 * - Messages written without a connection wait here and go out when it is
 *   back; `PendingSends` in the root layout sends those of closed chats.
 * - Replies after `readThrough` stay unread (scrolled up, or the screen
 *   covered), so their pushes still go out.
 * - Stop asks first when it would also end working sub-chats or running
 *   background commands; a lone reply still stops in one tap.
 */
export function useChatSession(input: {
  client: ReturnType<typeof useAccount>["client"];
  workspaceId: string;
  sessionId: string;
  readThrough: number | null;
}) {
  const { workspaces } = useAccount();
  // A chat opened from another workspace follows that workspace's setting.
  const settings = workspaces.find((workspace) => workspace.id === input.workspaceId)?.settings;
  return useOpenGeniNativeSession({
    client: input.client,
    sessionId: input.sessionId,
    workspaceId: input.workspaceId,
    busySend: resolveWorkspaceBusySend(settings),
    offerQueue: true,
    offlineSendQueue: true,
    confirmStopBeyondReply: true,
    nameProviderBlocks: true,
    readThrough: input.readThrough,
  });
}
