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
  const { account, client, status, workspaceId } = useAccount();
  // Only a signed-in account reads its inbox; its workspace's live stream
  // says when it changed.
  const inbox = useNativeInbox(client, {
    enabled: status === "ready",
    liveWorkspaceId: workspaceId,
  });
  // Every read moves the app-icon badge and clears this account's delivered
  // notifications that are no longer open: on mount, coming to the
  // foreground, polls and reads a live hint triggers.
  const data = inbox.data;
  const subjectId = account?.subjectId ?? null;
  useEffect(() => {
    if (status === "ready" && data) void syncInboxBadge(data, subjectId);
  }, [data, status, subjectId]);
  return <InboxContext.Provider value={inbox}>{children}</InboxContext.Provider>;
}

export function useAppInbox(): AppInbox {
  const inbox = useContext(InboxContext);
  if (!inbox) throw new Error("useAppInbox needs AppInboxProvider");
  return inbox;
}
