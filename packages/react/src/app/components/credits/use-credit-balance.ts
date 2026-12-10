import type { ChatClient } from "@opengeni/sdk";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { useCallback, useState } from "react";
import { useSharedQuery } from "../../../hooks/shared-query";
import { MOUNT_READ_REUSE_MS } from "../../../lib/mount-read-reuse";
import { billingSummaryQueryKey } from "../../lib/billing-summary-read";

/**
 * What the organization's billing summary says about its credit, so a
 * credit notice can tell "no credit at all" from "credit this model can't
 * use" and word each one truthfully. `null` while it loads, without
 * `billing:read`, or when the read fails: then neither is known.
 */
export type CreditBalance = {
  /** Billing is on for this deployment (`stripe` or another non-disabled mode). */
  billingEnabled: boolean;
  stripeEnabled: boolean;
  /** Any positive balance, including promotional credit for other models. */
  someCredit: boolean;
  /** The balance itself, for a place that shows it (the chat's Details). */
  balanceMicros: number;
  currency: string;
};

export function useCreditBalance(
  client: ChatClient<OpenGeniBrowserClient>,
  accountId: string | null | undefined,
  canReadBilling: boolean,
): { balance: CreditBalance | null; settled: boolean } {
  const key = accountId && canReadBilling ? accountId : null;
  // The same read as the rail's credit row, so a page sends one request.
  const load = useCallback(
    async () => await client.getBilling({ accountId: key ?? "" }),
    [client, key],
  );
  const summary = useSharedQuery(client, billingSummaryQueryKey(key ?? ""), load, {
    enabled: key !== null,
  });
  // The rail may hold a summary read a while ago: while it is re-read, the
  // balance is not settled, so a notice waits for the current one.
  const [mountedAt] = useState(() => Date.now());
  if (!key) return { balance: null, settled: true };
  if (summary.loading) return { balance: null, settled: false };
  const current =
    summary.updatedAt !== null && summary.updatedAt >= mountedAt - MOUNT_READ_REUSE_MS;
  if (summary.fetching && !current && !summary.error) return { balance: null, settled: false };
  const data = summary.error ? null : summary.data;
  return {
    balance: data
      ? {
          billingEnabled: data.mode !== "disabled",
          stripeEnabled: data.mode === "stripe",
          someCredit: data.balance.balanceMicros > 0,
          balanceMicros: data.balance.balanceMicros,
          currency: data.balance.currency,
        }
      : null,
    settled: true,
  };
}
