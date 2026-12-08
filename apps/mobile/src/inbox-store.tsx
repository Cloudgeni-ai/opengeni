import { useNativeInbox } from "@opengeni/react-native/timeline";
import { createContext, useContext, useEffect, type ReactNode } from "react";
import { useAccount } from "@/account";
import { syncInboxBadge } from "@/notifications";

/*
 * One inbox for the whole app: the bar's Inbox badge and the Inbox screen read
 * the same list, so answering or dismissing a row updates the count at once,
 * and only one poller runs however many screens show the bar. The app-icon
 * badge follows the same list, whichever screen is open.
 */

type AppInbox = ReturnType<typeof useNativeInbox>;

const InboxContext = createContext<AppInbox | null>(null);

export function AppInboxProvider({ children }: { children: ReactNode }) {
  const { client, status, workspaceId } = useAccount();
  // Only a signed-in account reads its inbox; its workspace's live stream
  // says when it changed.
  const inbox = useNativeInbox(client, {
    enabled: status === "ready",
    liveWorkspaceId: workspaceId,
  });
  // Every read moves the app-icon badge and clears delivered notifications
  // that are no longer open, including reads a live hint triggers.
  const data = inbox.data;
  useEffect(() => {
    if (status === "ready" && data) void syncInboxBadge(data);
  }, [data, status]);
  return <InboxContext.Provider value={inbox}>{children}</InboxContext.Provider>;
}

export function useAppInbox(): AppInbox {
  const inbox = useContext(InboxContext);
  if (!inbox) throw new Error("useAppInbox needs AppInboxProvider");
  return inbox;
}
