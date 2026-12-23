// Settings > You > Preferences: the person's own inbox settings. The Inbox
// page keeps one quiet icon that opens them here.
import type { InboxSettings, InboxTidyPolicy } from "@opengeni/sdk";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { useDecisionCards } from "@opengeni/react/app/lib/inbox";
import { userErrorText } from "@opengeni/react/ui/api-error";
import { ChoiceCard, ChoiceCards } from "@opengeni/react/ui/choice-cards";
import { Section } from "@opengeni/react/ui/section";
import { SettingRow, SettingRowGroup } from "@opengeni/react/ui/setting-row";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import { Switch } from "@opengeni/react/ui/switch";
import { CardKeeperRow } from "./card-keeper-row";

/** The id the Inbox page's settings icon opens Preferences at. */
export const INBOX_SETTINGS_ANCHOR = "inbox";

/** Placeholder rows the height of the setting rows they stand for, so nothing jumps. */
function SkeletonRows({ count }: { count: number }) {
  return (
    <div className="divide-y divide-border" aria-busy="true">
      {Array.from({ length: count }, (_, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- fixed placeholder rows
        <div key={index} className="flex flex-col gap-2 py-4">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ))}
    </div>
  );
}

/**
 * The person's inbox settings. Paused goals are off by default: a goal the
 * agent paused usually reads like its reply, and the reply is already in the
 * session. The tidy policy decides which agents may remove items; answering
 * and approving stay with the person either way.
 *
 * `scrollIntoView` (opened from the Inbox page) brings them to the top at
 * once, and again once they've loaded, as the rows below may let the page
 * scroll further than their placeholders did.
 */
export function InboxSettingsSections({
  workspaceId,
  workspaceName,
  scrollIntoView = false,
}: {
  workspaceId: string;
  workspaceName: string;
  scrollIntoView?: boolean;
}) {
  const context = useAppContext();
  const [settings, setSettings] = useState<InboxSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const members = useMemberNotifications(workspaceId);
  const cards = useDecisionCards().stack?.enabled === true;
  const sectionRef = useRef<HTMLElement>(null);
  const loaded = settings !== null;
  useLayoutEffect(() => {
    if (scrollIntoView) sectionRef.current?.scrollIntoView({ block: "start" });
  }, [scrollIntoView, loaded]);
  useEffect(() => {
    let current = true;
    void context.client
      .getInboxSettings()
      .then((next) => {
        if (current) setSettings(next);
      })
      .catch(() => {
        if (current)
          setSettings({
            tidyPolicy: "own_sessions",
            pausedGoals: false,
            replies: false,
            timeSensitiveNeedsYou: false,
          });
      });
    return () => {
      current = false;
    };
  }, [context.client]);

  const change = async (next: Partial<InboxSettings>) => {
    const previous = settings;
    if (!previous) return;
    const wanted = { ...previous, ...next };
    setSettings(wanted);
    setSaving(true);
    try {
      setSettings(await context.client.updateInboxSettings(wanted));
    } catch (error) {
      setSettings(previous);
      toast.error(userErrorText(error, "Couldn't save that. Try again."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <Section ref={sectionRef} id={INBOX_SETTINGS_ANCHOR} title="Inbox" className="scroll-mt-6">
        {settings === null ? (
          <SkeletonRows count={3} />
        ) : (
          <SettingRowGroup>
            <CardKeeperRow workspaceId={workspaceId} />
            <SettingRow
              label="Paused goals"
              description="When an agent pauses a goal it's working on for you. Off keeps them in their sessions only."
              control={
                <Switch
                  checked={settings.pausedGoals ?? false}
                  pending={saving}
                  onCheckedChange={(checked) => void change({ pausedGoals: checked })}
                />
              }
            />
            <SettingRow
              label="Replies"
              description="Each session's latest reply, below what needs you. It stays, read or not, until you dismiss it."
              control={
                <Switch
                  checked={settings.replies ?? false}
                  pending={saving}
                  onCheckedChange={(checked) => void change({ replies: checked })}
                />
              }
            />
            {members.shared ? (
              <SettingRow
                label="From teammates' agents"
                description={`Let agents working for other members of ${workspaceName} notify you. You'll see who each one is from.`}
                control={
                  <Switch
                    checked={members.allowOthers ?? false}
                    pending={members.saving || members.allowOthers === null}
                    onCheckedChange={(checked) => void members.change(checked)}
                  />
                }
              />
            ) : null}
            <SettingRow
              label="Questions and approvals are time-sensitive"
              description="Their alerts on the Opengeni phone app break through Focus on iPhone, since the agent waits until you answer."
              control={
                <Switch
                  checked={settings.timeSensitiveNeedsYou ?? false}
                  pending={saving}
                  onCheckedChange={(checked) => void change({ timeSensitiveNeedsYou: checked })}
                />
              }
            />
          </SettingRowGroup>
        )}
      </Section>
      <Section
        title="What agents can do in your inbox"
        description={
          cards
            ? "Agents never approve for you, and answer a card only with what you told them. This decides what else they may see, snooze and clear."
            : "Agents never answer or approve for you. This decides what they may see, snooze and clear."
        }
      >
        {settings === null ? (
          <SkeletonRows count={3} />
        ) : (
          <ChoiceCards
            variant="list"
            aria-label="What agents can do in your inbox"
            value={settings.tidyPolicy}
            disabled={saving}
            onValueChange={(value) => void change({ tidyPolicy: value as InboxTidyPolicy })}
          >
            <ChoiceCard
              value="own_sessions"
              title="Clear their own notes"
              description="An agent's notes can be cleared by it or the sessions that started it."
            />
            <ChoiceCard
              value="any_agent"
              title="Tidy any agent's notes"
              description="Any agent working for you can clear notes that are done."
            />
            <ChoiceCard
              value="full_access"
              title="Full access"
              description="Any agent working for you can see all chat items here, including questions and replies, and snooze or clear them. Ask one to catch you up."
            />
          </ChoiceCards>
        )}
      </Section>
    </>
  );
}

/**
 * The person's own choice, per workspace, to let other members' agents notify
 * them (off by default). Only offered where there are other members to hear from.
 */
function useMemberNotifications(workspaceId: string) {
  const context = useAppContext();
  const [state, setState] = useState<{
    workspaceId: string;
    shared: boolean;
    allowOthers: boolean | null;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let current = true;
    void Promise.all([
      context.client
        .listWorkspaceMembers(workspaceId)
        // People only: a product's end users and services aren't someone to notify.
        .then(
          (members) => members.filter((member) => member.subjectId.startsWith("user:")).length > 1,
        )
        // Unknown membership: still offer the setting.
        .catch(() => true),
      context.client
        .getMemberNotifications(workspaceId)
        .then((setting) => setting.allowOthers)
        .catch(() => null),
    ]).then(([shared, allowOthers]) => {
      if (current) setState({ workspaceId, shared: shared && allowOthers !== null, allowOthers });
    });
    return () => {
      current = false;
    };
  }, [context.client, workspaceId]);
  const loaded = state?.workspaceId === workspaceId ? state : null;
  const change = async (allowOthers: boolean) => {
    if (!loaded) return;
    setState({ ...loaded, allowOthers });
    setSaving(true);
    try {
      const saved = await context.client.updateMemberNotifications(workspaceId, { allowOthers });
      setState({ ...loaded, allowOthers: saved.allowOthers });
    } catch (error) {
      setState(loaded);
      toast.error(userErrorText(error, "Couldn't save that. Try again."));
    } finally {
      setSaving(false);
    }
  };
  return {
    shared: loaded?.shared ?? false,
    allowOthers: loaded?.allowOthers ?? null,
    saving,
    change,
  };
}
