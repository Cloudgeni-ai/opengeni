import { createBrowserAccountsClient } from "@opengeni/sdk/accounts";
import { apiBaseUrl, currentManagedActorEpoch, managedActorFetch } from "@/api";

/** Refuses to go on once this page's browser account is no longer the selected one. */
export function assertManagedActor(actorEpoch: string | null): void {
  if (currentManagedActorEpoch() !== actorEpoch) {
    throw new DOMException("The browser account changed", "AbortError");
  }
}

/**
 * What the API needs before it changes a person's sign-ins in a browser that
 * keeps several accounts: proof of the browser's session set, and of the
 * account this page was opened for.
 */
export async function managedActorMutationHeaders(
  actorEpoch: string | null,
): Promise<Record<string, string>> {
  assertManagedActor(actorEpoch);
  const projection = await createBrowserAccountsClient({
    baseUrl: apiBaseUrl,
    fetch: managedActorFetch,
  }).getSessionSet();
  assertManagedActor(actorEpoch);
  if (!projection.selectedSlotId || projection.actorEpoch !== actorEpoch) {
    throw new DOMException("The browser account changed", "AbortError");
  }
  return {
    "x-opengeni-session-csrf": projection.csrfToken,
    "x-opengeni-actor-epoch": projection.actorEpoch,
  };
}
