import { AccountDeletionPreview, StartAccountDeletionResponse } from "@opengeni/contracts";
import { createBrowserAccountsClient } from "@opengeni/sdk/accounts";
import { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import { apiBaseUrl, currentManagedActorEpoch, managedActorFetch } from "@/api";

export const ACCOUNT_DELETION_RECEIPT = "opengeni:account-deletion-requested";

const RETURN_KEY = "opengeni:account-deletion-return";

/** Brings the person back to the deletion dialog after signing in again. A UI hint, never authority. */
export function retainAccountDeletionReturn(userId: string): void {
  try {
    sessionStorage.setItem(
      RETURN_KEY,
      JSON.stringify({ userId, expiresAt: Date.now() + 15 * 60_000 }),
    );
  } catch {
    /* Storage may be blocked. The page still opens, without the dialog. */
  }
}

export function isAccountDeletionReturn(userId: string): boolean {
  try {
    const value = JSON.parse(sessionStorage.getItem(RETURN_KEY) ?? "null") as {
      userId?: unknown;
      expiresAt?: unknown;
    } | null;
    return value?.userId === userId && Number(value.expiresAt) > Date.now();
  } catch {
    return false;
  }
}

export function clearAccountDeletionReturn(): void {
  try {
    sessionStorage.removeItem(RETURN_KEY);
  } catch {
    /* Storage may be blocked. */
  }
}

export function createAccountDeletionApi(mode: "legacy" | "dual" | "broker") {
  const actorEpoch = currentManagedActorEpoch();
  function assertActor() {
    if (actorEpoch !== currentManagedActorEpoch()) {
      throw new DOMException("The browser account changed", "AbortError");
    }
  }
  function client(headers?: Record<string, string>) {
    return new OpenGeniBrowserClient({
      baseUrl: apiBaseUrl,
      ...(headers ? { headers } : {}),
      readRetry: false,
      fetch: (input, init) => {
        assertActor();
        return managedActorFetch(input, { ...init, credentials: "include" });
      },
    });
  }
  return {
    async preview(signal?: AbortSignal) {
      assertActor();
      const body = await client().getAccountDeletion({ signal });
      assertActor();
      return AccountDeletionPreview.parse(body);
    },
    async start(operationId: string) {
      assertActor();
      const headers: Record<string, string> = {};
      if (mode !== "legacy") {
        const projection = await createBrowserAccountsClient({
          baseUrl: apiBaseUrl,
          fetch: managedActorFetch,
        }).getSessionSet();
        assertActor();
        if (!projection.selectedSlotId || projection.actorEpoch !== actorEpoch) {
          throw new DOMException("The browser account changed", "AbortError");
        }
        headers["x-opengeni-session-csrf"] = projection.csrfToken;
        headers["x-opengeni-actor-epoch"] = projection.actorEpoch;
      }
      const body = await client(headers).requestAccountDeletion({ confirm: "DELETE", operationId });
      assertActor();
      return StartAccountDeletionResponse.parse(body);
    },
  };
}
