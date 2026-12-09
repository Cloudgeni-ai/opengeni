import type { CodexAccount, CodexAccountOverview } from "@opengeni/sdk";
import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { MODEL_SETTINGS_STALE_TIME_MS, useSharedQuery } from "@opengeni/react/app/lib/shared-query";
import { codexOverviewUsage } from "@/components/models/codex-overview-usage";

function organizationCodexOverviewPath(organizationId: string, accountId: string) {
  return `/v1/organizations/${encodeURIComponent(organizationId)}/codex/accounts/${encodeURIComponent(accountId)}/overview`;
}

/**
 * One organization account's overview: its saved reading at once (no provider
 * call, never waiting on other accounts), replaced by the live read when that
 * lands. `data` is the newest of the two; `live` is the live read alone, for
 * reset details, which only a live read carries. `fetching` stays true while
 * the live read is in flight.
 */
export function useOrganizationCodexOverview(
  client: ChatClient<OpenGeniBrowserClient>,
  organizationId: string,
  account: CodexAccount,
  enabled = true,
) {
  const readable = enabled && account.status === "active";
  const stored = useSharedQuery<CodexAccountOverview>(
    client,
    ["model-settings", "organization-codex-overview", organizationId, account.id, "stored"],
    () =>
      client.requestJson<CodexAccountOverview>(
        "GET",
        `${organizationCodexOverviewPath(organizationId, account.id)}?source=stored`,
      ),
    { enabled: readable, staleTimeMs: MODEL_SETTINGS_STALE_TIME_MS },
  );
  const live = useSharedQuery<CodexAccountOverview>(
    client,
    ["model-settings", "organization-codex-overview", organizationId, account.id],
    () =>
      client.requestJson<CodexAccountOverview>(
        "GET",
        organizationCodexOverviewPath(organizationId, account.id),
      ),
    { enabled: readable, staleTimeMs: MODEL_SETTINGS_STALE_TIME_MS },
  );
  const data = live.data ?? stored.data;
  return {
    ...live,
    data,
    loading: data === null && (live.loading || stored.loading),
    live: live.data,
  };
}

export function useOrganizationCodexUsage(
  client: ChatClient<OpenGeniBrowserClient>,
  organizationId: string,
  account: CodexAccount,
  enabled = true,
) {
  // Usage and reset inventory come from the same independently-settled read:
  // prefetching the detail never makes a second live provider usage request,
  // and the list row and the account page read the usage the same way.
  const query = useOrganizationCodexOverview(client, organizationId, account, enabled);
  const usage = query.data?.usage;
  const data = usage ? codexOverviewUsage(usage) : null;
  return { ...query, data, source: usage?.source, resetCredits: query.data?.resetCredits };
}

/** Mounted with list rows: opening a detail reuses these exact retained keys. */
export function OrganizationCodexDetailPrefetch({
  client,
  organizationId,
  account,
}: {
  client: ChatClient<OpenGeniBrowserClient>;
  organizationId: string;
  account: CodexAccount;
}) {
  useOrganizationCodexOverview(client, organizationId, account);
  return null;
}
