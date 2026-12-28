import type { Database } from "./database";
import { subscriptionAuthorityV2ForAcceptanceInTransaction } from "./subscription-core-acceptance-authority";
import { SUBSCRIPTION_CORE_CODEX_PROVIDER } from "./subscription-core-codex-provider";

export function codexSubscriptionAuthorityV2ForAcceptanceInTransaction(
  tx: Database,
  input: Parameters<typeof subscriptionAuthorityV2ForAcceptanceInTransaction>[2],
): ReturnType<typeof subscriptionAuthorityV2ForAcceptanceInTransaction> {
  return subscriptionAuthorityV2ForAcceptanceInTransaction(
    tx,
    SUBSCRIPTION_CORE_CODEX_PROVIDER,
    input,
  );
}
