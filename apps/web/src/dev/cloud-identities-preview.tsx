import { useMemo, useState } from "react";
import { Toaster } from "sonner";

import { CloudIdentitiesSettings } from "@/components/settings/cloud-identities-page";
import type { CloudIdentityCloud } from "@/lib/cloud-identities-route";

/**
 * Local-only fixture for Settings > Cloud identities. `?cloud=aws|azure|gcp`
 * opens a cloud's page; `&verify=fail` makes verify fail; `&paused=1` pauses
 * the saved Azure identity. No cloud calls.
 */
export function CloudIdentitiesPreview() {
  const [params] = useState(() => new URLSearchParams(window.location.search));
  const [cloud, setCloud] = useState(params.get("cloud") as CloudIdentityCloud | null);
  const workspaceId = "8c1f9a52-3b7e-4d1a-9f0e-2a6b5c4d3e21";
  const issuer =
    "https://app.opengeni.ai/v1/organizations/5f3e2a10-7c4b-4e8d-a1f2-9b8c7d6e5f40/identity";
  const timestamp = "2026-12-10T10:00:00.000Z";
  const client = useMemo(() => {
    let state: Record<string, unknown> = {
      issuer,
      jwksUri: `${issuer}/jwks.json`,
      subject: `workspace:${workspaceId}`,
      issuerReady: true,
      awsExternalIdEnabled: false,
      aws: null,
      azure: {
        tenantId: "4b2a1c3d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
        clientId: "9e8d7c6b-5a4f-4e3d-2c1b-0a9f8e7d6c5b",
        subscriptionId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
        enabled: params.get("paused") !== "1",
        audience: "api://AzureADTokenExchange",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      gcp: null,
    };
    return {
      async requestJson(method: string, path: string, body?: Record<string, unknown>) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (method === "GET") return state;
        if (method === "PUT") {
          const target = path.split("/").at(-1)!;
          state = {
            ...state,
            [target]: {
              ...body,
              enabled: true,
              createdAt: timestamp,
              updatedAt: timestamp,
            },
          };
          return state;
        }
        if (method === "POST") {
          return params.get("verify") === "fail"
            ? {
                ok: false,
                message: `Azure refused Opengeni's token: AADSTS700213: No matching federated identity record found for presented assertion subject 'workspace:${workspaceId}'. Add a federated credential with issuer ${issuer}, subject workspace:${workspaceId} and audience api://AzureADTokenExchange.`,
              }
            : { ok: true, message: null };
        }
        return null;
      },
    };
  }, [issuer, params, workspaceId]);
  return (
    <div className="mx-auto w-full max-w-[960px] px-8 py-8 max-sm:px-4">
      {cloud ? null : (
        <header className="mb-6">
          {/* The settings shell's header, as Settings > Cloud identities shows it. */}
          <h1 className="m-0 text-xl leading-7 font-semibold text-fg">Cloud identities</h1>
          <p className="m-0 mt-1 text-sm text-fg-muted">
            Agents in Platform work in your AWS, Azure and Google Cloud accounts as these
            identities, with no keys stored.
          </p>
        </header>
      )}
      <CloudIdentitiesSettings
        client={client as never}
        workspaceId={workspaceId}
        cloud={cloud ?? undefined}
        onOpen={(next) => setCloud(next ?? null)}
      />
      <Toaster />
    </div>
  );
}
