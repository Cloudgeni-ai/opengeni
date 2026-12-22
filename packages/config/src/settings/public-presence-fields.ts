import { DEFAULT_OPENGENI_DOCUMENTATION_URL } from "@opengeni/contracts";
import { z } from "zod";
import { EnvBoolean, PublicHttpUrl } from "./env-values";

export const publicPresenceFields = {
  analyticsEnabled: EnvBoolean.default(false),
  analyticsConsentRequired: EnvBoolean.default(true),
  analyticsReoClientId: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9_-]+$/u)
    .optional(),
  analyticsPosthogProjectKey: z.string().min(1).max(256).optional(),
  analyticsPosthogHost: z.string().url().max(2_048).optional(),
  analyticsGa4MeasurementId: z
    .string()
    .max(32)
    .regex(/^G-[A-Z0-9]+$/u)
    .optional(),
  // Optional operator-owned legal documents linked from the signed-out console.
  // Unset by default, so a self-hosted deployment never shows another operator's
  // policies; the managed service points these at its own published pages.
  legalPrivacyPolicyUrl: PublicHttpUrl.optional(),
  legalTermsOfServiceUrl: PublicHttpUrl.optional(),
  // Optional operator support address, shown as a "Contact support" mailto link
  // on the signed-out page and in the Help menu. Unset by default for the same
  // reason as the legal links.
  supportEmail: z.string().trim().email().max(254).optional(),
  // Optional operator statements the agent's privacy_facts tool reports: where
  // the app's data (database, files, backups) is hosted, in plain words, and a
  // published subprocessor list. Unset by default, so a self-hosted deployment
  // claims nothing and the tool says unknown.
  dataHostingLocation: z.string().trim().min(1).max(200).optional(),
  legalSubprocessorsUrl: PublicHttpUrl.optional(),
  publicBaseUrl: z.string().url().optional(),
  // Where other services send webhooks (event sources, the GitHub App's event
  // webhook, MCP Events webhook delivery), when that is a different public
  // address than publicBaseUrl: for example a console reachable only on a
  // private network, with just the signed webhook paths published. Absent
  // means publicBaseUrl.
  webhookBaseUrl: z.string().url().optional(),
  // Where clouds fetch the organizations' identity issuer documents
  // (discovery and public keys) when this deployment's own URL is private:
  // the public URL of an S3 bucket, Azure Blob container or GCS bucket.
  // Workspace and auto-connect tokens then name it as their issuer. Absent
  // means publicBaseUrl.
  identityIssuerUrl: PublicHttpUrl.optional(),
  // The bucket (or container) at identityIssuerUrl that Opengeni writes those
  // documents to, with the file store's backend and credentials. Absent: the
  // operator copies them there.
  identityIssuerBucket: z.string().trim().min(1).max(222).optional(),
  // Product documentation the web console links from its Help menu. Absent
  // means the public Opengeni docs; `none` hides the link for deployments that
  // publish no documentation of their own.
  documentationUrl: z.preprocess(
    (value) =>
      typeof value === "string"
        ? value.trim().toLowerCase() === "none"
          ? null
          : value.trim()
        : value,
    z
      .url({
        protocol: /^https?$/u,
        error: "must be an absolute http(s) URL or none",
      })
      .nullable()
      .default(DEFAULT_OPENGENI_DOCUMENTATION_URL),
  ),
  // Standards-based OAuth authorization server for external workspace MCP
  // clients. Opt-in because it creates a new public authentication surface.
  mcpOauthEnabled: EnvBoolean.default(false),
  // Client source address for every API rate limit, abuse quota, and auth
  // session record (Better Auth, MCP OAuth registration, enrollment, account
  // setup, login transactions). Forwarded client addresses are ignored by
  // default so a caller cannot choose its own bucket. Operators may trust an
  // exact number of proxy hops only when direct access to the API is blocked.
  apiTrustedProxyHops: z.coerce.number().int().min(0).max(16).default(0),
  // Optional comma-separated CIDRs (or single addresses) of the proxy that
  // connects to the API. When set, forwarded client addresses are honored
  // only for requests whose transport peer is inside one of them.
  apiTrustedProxyCidrs: z.string().default(""),
  // Browser origin when the web app and API use separate origins in local
  // development. Production normally leaves this unset and uses publicBaseUrl.
  webBaseUrl: z.string().url().optional(),
  // The Excel add-in people connect workbooks with, as agents name it to them
  // ("open the <name> add-in"), and the page that shows how to add it. A
  // product that ships its own branded add-in sets both; otherwise agents name
  // Opengeni's and link this deployment's web app page.
  officeAddinName: z.string().trim().min(1).max(80).default("Opengeni"),
  officeAddinInstallUrl: z.string().url().optional(),
  // The Chrome extension that connects people's own Chrome to their connected
  // computer, as agents and the chat name it, and where it is installed (its
  // Chrome Web Store page). A product that ships its own branded build of the
  // extension sets both; otherwise they name and link Opengeni Browser.
  browserExtensionName: z.string().trim().min(1).max(80).default("Opengeni Browser"),
  browserExtensionInstallUrl: z.string().url().startsWith("https://").optional(),
  // Base URL for the bring-your-own-compute agent release assets the get.<domain>
  // install routes redirect to. Defaults to this repo's GitHub Releases. The route
  // appends `/download/agent-v<ver>/<asset>`.
  agentReleasesBaseUrl: z
    .string()
    .url()
    .default("https://github.com/Cloudgeni-ai/opengeni/releases"),
  // Optional operator promotion pointer for `/agent/latest/*` and the stable
  // update channel. Versioned agent releases are immutable; setting this pins,
  // promotes or rolls back the stable channel without moving or deleting a
  // provider tag. Unset, the API serves the agent release of its own source
  // tree (agent/Cargo.toml), so the stable agent advances with the control
  // plane instead of staying at whatever version a default once named.
  agentStableVersion: z
    .string()
    .regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u)
    .optional(),
  // Optional pin for the desktop app served by /desktop/latest/*. When unset,
  // the newest desktop-v release on the agent release repository is served.
  desktopStableVersion: z
    .string()
    .regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u)
    .optional(),
  // Whether the API may ask the release host (GitHub by default) which desktop
  // release is newest. Off, the API never makes that request: with
  // desktopStableVersion set, /desktop/* serves that release; without it, the
  // /desktop/* routes answer 404.
  desktopReleaseLookupEnabled: EnvBoolean.default(true),
  // Whether Capabilities may search the public MCP registry
  // (registry.modelcontextprotocol.io) when a person asks for it. Off, the
  // search answers with no results and the API never contacts the registry;
  // the stored catalog and configured connections are unaffected.
  mcpRegistryDiscoveryEnabled: EnvBoolean.default(true),
  // Keep remote MCP servers' tool lists across turns in each worker, keyed by
  // workspace, person, server configuration and the exact credential used, for
  // at most ten minutes (refreshed in the background after one). Off, every
  // turn lists every remote server live, as before.
  mcpToolListCacheEnabled: EnvBoolean.default(true),
  // Optional independent beta-channel pointer. When unset, the beta update
  // manifest route is unavailable rather than silently serving stable.
  agentBetaVersion: z
    .string()
    .regex(/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u)
    .optional(),
  // Bring every live Connected Machine to its channel's promoted build without
  // a click. The agent applies an update only at an idle point, so this never
  // interrupts accepted work; a busy machine is retried until it can apply.
  agentAutoUpdate: EnvBoolean.default(true),
};
