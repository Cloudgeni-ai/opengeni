import type { EntraSsoConnection, GetEntraSsoResponse } from "@opengeni/contracts/entra-sso";
import type { OpenGeniBrowserClient } from "@opengeni/sdk/browser";
import type { ChatClient } from "@opengeni/sdk";
import { SectionStack } from "@opengeni/react/ui/section";
import { Toaster } from "sonner";
import { EntraSsoSection } from "@/components/organization/entra-sso-section";

/**
 * Local-only fixture for Organization settings > Security & data > Single
 * sign-on. `?sso=none|connected|on|required`, `&owner=0` for an admin.
 * No Microsoft calls; Connect stays on this page.
 */
export function EntraSsoPreview() {
  const params = new URLSearchParams(window.location.search);
  const stage = params.get("sso") ?? "connected";
  const isOwner = params.get("owner") !== "0";
  let connection: EntraSsoConnection | null =
    stage === "none"
      ? null
      : {
          tenantId: "017dcee4-abab-4d45-9546-a26f65d15431",
          tenantName: "Contoso",
          verifiedDomains: ["contoso.com", "contoso.onmicrosoft.com", "fabrikam.com"],
          domains: stage === "connected" ? [] : ["contoso.com"],
          enabled: stage === "on" || stage === "required",
          requireSso: stage === "required",
          emergencyOwner: stage === "required" ? "user:preview" : null,
          connectedBy: "alex@contoso.com",
          connectedAt: "2026-11-30T10:00:00Z",
          userCount: stage === "connected" ? 0 : 12,
          revision: 1,
        };
  const client = {
    async requestJson(method: string, _path: string, body?: Record<string, unknown>) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      if (method === "GET") return { available: true, connection } satisfies GetEntraSsoResponse;
      if (method === "POST") return { url: window.location.href };
      if (method === "PATCH" && connection) {
        const { expectedRevision: _revision, ...change } = body ?? {};
        const enabled = (change.enabled as boolean | undefined) ?? connection.enabled;
        connection = {
          ...connection,
          ...change,
          enabled,
          requireSso:
            enabled && ((change.requireSso as boolean | undefined) ?? connection.requireSso),
          revision: connection.revision + 1,
        };
        return { connection, endedSessions: change.requireSso === true ? 3 : 0 };
      }
      connection = null;
      return null;
    },
  } as unknown as ChatClient<OpenGeniBrowserClient>;
  return (
    <div className="mx-auto w-full max-w-3xl p-8">
      <SectionStack>
        <EntraSsoSection client={client} organizationId="preview-organization" isOwner={isOwner} />
      </SectionStack>
      <Toaster />
    </div>
  );
}
