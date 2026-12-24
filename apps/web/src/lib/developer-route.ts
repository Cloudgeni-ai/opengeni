/* URL state for the Developer pages (workspace and organization settings):
     (none)                                   the list
     view=new-webhook                         Add webhook
     webhook=<id>                             a webhook's page
     webhook=<id>&view=edit-webhook           Edit webhook
     view=credential-provider                 the credential provider's page
     view=connect-credential-provider         Connect (or replace) a provider
     view=connect-agent                       Connect an agent (organization only)
     agent=<id>                               a connected agent's page (organization only)
     view=new-service-account                 New service account (organization only)
     serviceAccount=<id>                      a service account's page (organization only)
     view=new-personal-key                    Create personal key (organization only) */

export type DeveloperView =
  | "new-webhook"
  | "edit-webhook"
  | "credential-provider"
  | "connect-credential-provider"
  | "connect-agent"
  | "new-service-account"
  | "new-personal-key";

export const DEVELOPER_VIEWS: readonly DeveloperView[] = [
  "new-webhook",
  "edit-webhook",
  "credential-provider",
  "connect-credential-provider",
  "connect-agent",
  "new-service-account",
  "new-personal-key",
];

export type DeveloperLocation = {
  view?: DeveloperView;
  webhook?: string;
  agent?: string;
  serviceAccount?: string;
};

export function parseDeveloperView(value: unknown): DeveloperView | undefined {
  return DEVELOPER_VIEWS.find((view) => view === value);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseWebhookParam(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
}

export function parseAgentParam(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
}

/** Connected agents' auto-connect: "new" (set up) or an issuer's id. */
export function parseAutoConnectIssuerParam(value: unknown): string | undefined {
  if (value === "new") return "new";
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
}

export function parseServiceAccountParam(value: unknown): string | undefined {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : undefined;
}

/** The search params of one location, dropping what doesn't apply. */
export function developerSearch(location: DeveloperLocation): DeveloperLocation {
  const webhook = location.webhook;
  const view = location.view;
  if (view === "edit-webhook") return webhook ? { view, webhook } : {};
  if (view) return { view };
  if (location.agent) return { agent: location.agent };
  if (location.serviceAccount) return { serviceAccount: location.serviceAccount };
  return webhook ? { webhook } : {};
}
