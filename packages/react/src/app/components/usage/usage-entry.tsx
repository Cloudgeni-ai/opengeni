// Usage in always-loaded chrome: the account-menu row and the composer's
// near/at-limit notice. Eager and dependency-light (the SDK's `/usage/me` read
// plus the presentational React views); budget pages stay in their lazy chunk.
import { UsageLimitNoticeView, UsageMeterView, summarizeUsage } from "../../../usage";
import { getMyUsage, type WorkspaceUsageResponse } from "@opengeni/sdk/usage-allowances";
import { useNavigate } from "../../lib/navigation";
import { GaugeIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { DropdownMenuItem, DropdownMenuSeparator } from "../../../ui/dropdown-menu";
import { useOpenGeniText } from "../../../messages/runtime";
import { useAppContext } from "../../app-context";
import {
  CONSOLE_ALLOWANCE_LABELS,
  CONSOLE_PERSONAL_ALLOWANCE_REMEDY,
} from "../../lib/allowance-labels";
import { isPersonalWorkspace } from "../../lib/managed-self-context";

/** The signed-in person's `/usage/me`; nothing while unlimited or on error. */
export function useOwnUsage(workspaceId: string, refreshKey?: unknown) {
  return useOwnUsageState(workspaceId, refreshKey).summary;
}

// A Personal workspace has a limit only when its organization sets one per
// person, which most don't. Once a read finds it unlimited, the rest of this
// page load skips it instead of re-reading after every turn.
const unlimitedPersonalWorkspaces = new Set<string>();

/**
 * The person's usage in a workspace, with whether the read has finished
 * (`settled`): a failed read settles with nothing.
 */
export function useOwnUsageState(workspaceId: string, refreshKey?: unknown) {
  const context = useAppContext();
  const workspace = context.workspaces.find((candidate) => candidate.id === workspaceId) ?? null;
  const personal = isPersonalWorkspace(workspace, context.managedSelfContext);
  const known = Boolean(workspace);
  const enabled = known && !(personal && unlimitedPersonalWorkspaces.has(workspaceId));
  const client = context.client;
  const [usage, setUsage] = useState<{
    workspaceId: string;
    value: WorkspaceUsageResponse | null;
  } | null>(null);
  useEffect(() => {
    // Checked when a read would start, not a dependency: another reader finding
    // the workspace unlimited must not cancel the read this one has under way.
    if (!known || (personal && unlimitedPersonalWorkspaces.has(workspaceId))) return;
    const abort = new AbortController();
    getMyUsage(client, workspaceId, {}, { signal: abort.signal })
      .then((value) => {
        if (abort.signal.aborted) return;
        if (personal && summarizeUsage(value).state === "unlimited") {
          unlimitedPersonalWorkspaces.add(workspaceId);
        }
        setUsage({ workspaceId, value });
      })
      // Usage is a hint here: a failed or refused read just shows nothing.
      .catch(() => {
        if (!abort.signal.aborted) setUsage({ workspaceId, value: null });
      });
    return () => abort.abort();
  }, [client, known, personal, workspaceId, refreshKey]);
  const value = enabled && usage?.workspaceId === workspaceId ? usage.value : null;
  const summary = useMemo(() => (value ? summarizeUsage(value) : null), [value]);
  return { summary, personal, settled: !enabled || usage?.workspaceId === workspaceId };
}

/**
 * "Usage · 38% left" in the account menu while the current workspace has a
 * limit for you. Opens the workspace's Usage page. Nothing when unlimited.
 */
export function AccountUsageMenuItem({ workspaceId }: { workspaceId: string }) {
  const navigate = useNavigate();
  const summary = useOwnUsage(workspaceId);
  if (!summary || summary.state === "unlimited") return null;
  return (
    <>
      <DropdownMenuItem
        onSelect={() =>
          void navigate({
            to: "/workspaces/$workspaceId/settings",
            params: { workspaceId },
            search: { section: "usage" },
          })
        }
        className="gap-2"
      >
        <GaugeIcon />
        <span className="min-w-0 truncate">Usage</span>
        <UsageMeterView
          summary={summary}
          density="compact"
          className="pointer-events-none ml-auto shrink-0 [&>span:last-child]:w-10"
        />
      </DropdownMenuItem>
      <DropdownMenuSeparator />
    </>
  );
}

/**
 * The composer's near/at-limit line: what happened, who can raise it, when it
 * resets. A warning can be dismissed for this tab; reaching a limit can't.
 */
export function ComposerUsageNotice({
  workspaceId,
  refreshKey,
}: {
  workspaceId: string;
  refreshKey?: unknown | undefined;
}) {
  const t = useOpenGeniText();
  const { summary, personal } = useOwnUsageState(workspaceId, refreshKey);
  // In a Personal workspace the workspace's limit is the person's own.
  const labels = useMemo(
    () =>
      personal
        ? {
            workspaceWarning: (percent: string) =>
              t("usageLimitNotice.youVeUsedPercentOf", { percent }),
            workspaceExhausted: t("usageLimitNotice.youVeReachedYourUsage"),
            workspaceRemedy: CONSOLE_PERSONAL_ALLOWANCE_REMEDY,
          }
        : CONSOLE_ALLOWANCE_LABELS,
    [personal, t],
  );
  return (
    <UsageLimitNoticeView
      summary={summary}
      labels={labels}
      dismissStorageKey={`opengeni.usage-notice:${workspaceId}`}
    />
  );
}
