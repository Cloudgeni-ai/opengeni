// Settings > You > Preferences > Inbox: the chat that keeps the person's
// decision cards in order (docs/decision-cards.md). Only shown to someone who
// has cards.
import type { DecisionCardSettings } from "@opengeni/sdk";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { useDecisionCards } from "@opengeni/react/app/lib/inbox";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { SelectMenu, type SelectOption } from "@opengeni/react/ui/select-menu";
import { SettingRow } from "@opengeni/react/ui/setting-row";

const NOBODY = "nobody";
const SEARCH_AFTER_MS = 200;

type Chat = { id: string; title: string };

const chatOf = (session: { id: string; title?: string | null | undefined }): Chat => ({
  id: session.id,
  title: session.title?.trim() || "Untitled chat",
});

export function CardKeeperRow({ workspaceId }: { workspaceId: string }) {
  const { client, workspaces } = useAppContext();
  const enabled = useDecisionCards().stack?.enabled === true;
  const [keeper, setKeeper] = useState<DecisionCardSettings["keeper"] | undefined>(undefined);
  /** The keeper's own title: it may not be among the chats listed. */
  const [kept, setKept] = useState<Chat | null>(null);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ query: string; chats: Chat[] } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    client.getDecisionCardSettings(workspaceId).then(
      (settings) => current && setKeeper(settings.keeper),
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [client, enabled, workspaceId]);

  const keeperId = keeper?.sessionId;
  const keeperWorkspace = keeper?.workspaceId;
  useEffect(() => {
    if (!keeperId || !keeperWorkspace || kept?.id === keeperId) return;
    let current = true;
    client.getSession(keeperWorkspace, keeperId).then(
      (session) => current && setKept(chatOf(session)),
      // Deleted, or no longer theirs to open: it keeps nothing.
      () => current && setKept({ id: keeperId, title: "A chat you can't open" }),
    );
    return () => {
      current = false;
    };
  }, [client, keeperId, keeperWorkspace, kept?.id]);

  const asked = query.trim();
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const timer = setTimeout(
      () => {
        client
          .listSessionPage(workspaceId, {
            limit: 30,
            parentSessionId: null,
            ...(asked ? { search: asked } : {}),
          })
          .then(
            (page) =>
              current &&
              setFound({ query: asked, chats: [...page.pinned, ...page.sessions].map(chatOf) }),
            () => current && setFound({ query: asked, chats: [] }),
          );
      },
      asked ? SEARCH_AFTER_MS : 0,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [asked, client, enabled, workspaceId]);

  if (!enabled || keeper === undefined) return null;

  const elsewhere =
    keeper && keeper.workspaceId !== workspaceId
      ? (workspaces.find((each) => each.id === keeper.workspaceId)?.name ?? "Another workspace")
      : undefined;
  const listed = found?.chats ?? [];
  const options: SelectOption[] = [
    ...(asked ? [] : [{ value: NOBODY, label: "Nobody" }]),
    ...(keeper && !asked && !listed.some((chat) => chat.id === keeper.sessionId)
      ? [
          {
            value: keeper.sessionId,
            label: kept?.id === keeper.sessionId ? kept.title : "…",
            meta: elsewhere,
          },
        ]
      : []),
    ...listed.map((chat) => ({ value: chat.id, label: chat.title })),
  ];

  const choose = async (value: string) => {
    if (value === (keeper?.sessionId ?? NOBODY)) return;
    const before = keeper;
    const next = value === NOBODY ? null : { workspaceId, sessionId: value };
    const chat = listed.find((each) => each.id === value);
    if (chat) setKept(chat);
    setKeeper(next);
    setQuery("");
    setSaving(true);
    try {
      setKeeper((await client.setDecisionCardSettings(workspaceId, { keeper: next })).keeper);
    } catch (error) {
      setKeeper(before);
      toast.error(userErrorText(error, "Couldn't save that. Try again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SettingRow
      label="Who keeps your cards in order"
      description="Agents place their own cards. The agent in the chat you choose can see and move all of them."
      control={
        <SelectMenu
          variant="combobox"
          size="sm"
          align="end"
          aria-label="Who keeps your cards in order"
          options={options}
          value={keeper?.sessionId ?? NOBODY}
          onValueChange={(value) => void choose(value)}
          onSearchChange={setQuery}
          filterLocally={false}
          searching={found?.query !== asked}
          searchPlaceholder="Search chats"
          disabled={saving}
          className="w-60 max-w-full"
        />
      }
    />
  );
}
