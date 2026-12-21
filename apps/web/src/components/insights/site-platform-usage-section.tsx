import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ChatClient } from "@opengeni/sdk";
import type { SitePlatformUsage } from "@opengeni/sdk";
import { useEffect, useState } from "react";

import { Notice } from "@opengeni/react/ui/notice";
import { StatGroup, StatTile } from "@opengeni/react/ui/stat-tile";
import { apiErrorFacts } from "@opengeni/react/ui/api-error";
import {
  PLATFORM_METER_LABELS,
  PLATFORM_RECORDED_METER_LABELS,
  formatPlatformAmount,
  formatRecordedAmount,
} from "@opengeni/react/app/lib/site-publishing";
import { formatCredits } from "@/lib/usage-allowances";

export type SitePlatformUsageLoad =
  | { state: "loading" }
  | { state: "hidden" }
  | { state: "failed" }
  | { state: "ready"; usage: SitePlatformUsage };

/**
 * This month's Site platform metrics, separate from model charges and the
 * dashboard's selected window. Hidden where the workspace can't publish.
 */
export function useSitePlatformUsage(
  client: Pick<ChatClient<OpenGeniBrowserClient>, "getSitePlatformUsage">,
  workspaceId: string,
): SitePlatformUsageLoad {
  const [load, setLoad] = useState<SitePlatformUsageLoad>({ state: "loading" });
  useEffect(() => {
    const abort = new AbortController();
    setLoad({ state: "loading" });
    client
      .getSitePlatformUsage(workspaceId, { signal: abort.signal })
      .then((usage) => {
        if (!abort.signal.aborted) setLoad({ state: "ready", usage });
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        const { status } = apiErrorFacts(error);
        setLoad({
          state: status === 404 || status === 503 || status === 403 ? "hidden" : "failed",
        });
      });
    return () => abort.abort();
  }, [client, workspaceId]);
  return load;
}

function platformNote(usage: SitePlatformUsage): string {
  switch (usage.billingMode) {
    case "usage_only":
      return "Platform activity this month. Not charged.";
    case "shadow":
      return usage.shadowMicros > 0
        ? `Platform activity this month. Not charged yet; ${formatCredits(usage.shadowMicros)} would have been charged.`
        : "Platform activity this month. Not charged yet.";
    case "credits":
      return `Platform activity this month. Use above what's included is paid with credits; ${formatCredits(usage.chargedMicros)} charged so far.`;
  }
}

/** "of 1M included", and how far over it when use passed the allowance. */
function allowanceCaption(meter: SitePlatformUsage["meters"][number]): string {
  const included = `of ${formatPlatformAmount(meter.meter, meter.allowance)} included`;
  return meter.used > meter.allowance
    ? `${included} · ${formatPlatformAmount(meter.meter, meter.used - meter.allowance)} over`
    : included;
}

/**
 * One value per meter in the KPI tiles' style. Without a limit (usage_only)
 * a meter is a plain value; with one, the tile says how much is included.
 * App server code usage (`recorded`, absent from older servers) follows in
 * its own row: never charged, so it has no allowance, and where the page
 * talks about charges its tiles say "Not charged".
 */
export function SitePlatformUsageView({ usage }: { usage: SitePlatformUsage }) {
  const recorded = usage.recorded ?? [];
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {usage.brake.engaged ? (
        <Notice tone="failed" title="Apps are paused">
          Opengeni paused app writes, publishing and visitor agents while it reviews unusual usage.
          Pages still load.
        </Notice>
      ) : null}
      {usage.meters.length > 0 ? (
        <StatGroup columns={4} label="App platform activity this month">
          {usage.meters.map((meter) => (
            <StatTile
              key={meter.meter}
              label={PLATFORM_METER_LABELS[meter.meter]}
              value={formatPlatformAmount(meter.meter, meter.used)}
              {...(usage.billingMode === "usage_only" ? {} : { caption: allowanceCaption(meter) })}
            />
          ))}
        </StatGroup>
      ) : null}
      {recorded.length > 0 ? (
        <StatGroup columns={3} label="App server code this month">
          {recorded.map((entry) => (
            <StatTile
              key={entry.meter}
              label={PLATFORM_RECORDED_METER_LABELS[entry.meter]}
              value={formatRecordedAmount(entry.meter, entry.used)}
              {...(usage.billingMode === "usage_only" ? {} : { caption: "Not charged" })}
            />
          ))}
        </StatGroup>
      ) : null}
      <p className="text-xs leading-4.5 text-fg-subtle">{platformNote(usage)}</p>
    </div>
  );
}
