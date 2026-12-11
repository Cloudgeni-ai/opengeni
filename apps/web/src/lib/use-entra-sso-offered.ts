import type { GetEntraSsoResponse } from "@opengeni/contracts/entra-sso";
import { useEffect, useState } from "react";

import { useAppContext } from "@opengeni/react/app/app-context";

/**
 * Whether single sign-on is offered to this organization (switched on for it,
 * or already connected), so the simplified interface lists the page that
 * holds it. Asked only when `wanted`; false until known and on any error.
 */
export function useEntraSsoOffered(accountId: string | null, wanted: boolean): boolean {
  const { client } = useAppContext();
  const [offered, setOffered] = useState<{ accountId: string; value: boolean } | null>(null);
  useEffect(() => {
    if (!wanted || !accountId) return;
    let live = true;
    client
      .requestJson<GetEntraSsoResponse>("GET", `/v1/organizations/${accountId}/sso/microsoft`)
      .then((response) => {
        if (live) setOffered({ accountId, value: response.available });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [client, accountId, wanted]);
  return wanted && offered?.accountId === accountId && offered.value;
}
