import { useEffect, useState } from "react";

import { useAppContext, type AppContextValue } from "@opengeni/react/app/app-context";
import { orgName } from "@opengeni/react/app/lib/org";

/**
 * The organization's real name. Access grants usually carry none, so an
 * organization admin reads it from the organization overview; everyone else
 * gets null and the caller words the sentence without it ("your
 * organization"), never with an id.
 */
export function useOrganizationName(accountId: string, canReadOverview: boolean): string | null {
  return useOrganizationNameFrom(useAppContext(), accountId, canReadOverview);
}

/** The same name, for a component handed its app context as a prop. */
export function useOrganizationNameFrom(
  context: Pick<AppContextValue, "client" | "accessContext">,
  accountId: string,
  canReadOverview: boolean,
): string | null {
  const fromGrant = accountId ? orgName(accountId, context.accessContext.accountGrants) : null;
  const [fetched, setFetched] = useState<{ accountId: string; name: string } | null>(null);
  const client = context.client;
  const wanted = Boolean(accountId) && !fromGrant && canReadOverview;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    client
      // The organization summary only: no workspace page.
      .getOrganizationAdministrationOverview(accountId, { limit: 0, memberLimit: 0 })
      .then((overview) => {
        const name = overview?.organization?.name?.trim();
        if (live && name) setFetched({ accountId, name });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [client, accountId, wanted]);
  return fromGrant ?? (fetched?.accountId === accountId ? fetched.name : null);
}
