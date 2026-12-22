import { accountIdentityFacet } from "./facets";
import type { IntegrationDefinition, IntegrationDefinitionOAuth2Authentication } from "./types";

const googleDiscoveryUrl = (service: string, version: string): string =>
  `https://www.googleapis.com/discovery/v1/apis/${service}/${version}/rest`;

const googleOAuth = (scopes: readonly string[]): IntegrationDefinitionOAuth2Authentication => ({
  kind: "oauth2",
  provider: "google",
  authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
  tokenUrl: "https://oauth2.googleapis.com/token",
  scopes: ["openid", "email", "profile", ...scopes],
  tokenPlacement: { carrier: "header", name: "Authorization", prefix: "Bearer " },
});

export const GOOGLE_DRIVE_INTEGRATION_DEFINITION: IntegrationDefinition = {
  id: "google-drive",
  name: "Google Drive",
  summary: "Files, folders, permissions, and shared drives.",
  protocol: "openapi",
  provider: { id: "google", domain: "www.googleapis.com" },
  source: { kind: "google_discovery", url: googleDiscoveryUrl("drive", "v3") },
  baseUrl: "https://www.googleapis.com/drive/v3/",
  authentication: googleOAuth(["https://www.googleapis.com/auth/drive"]),
  healthCheck: {
    operationKey: "drive.about.get",
    arguments: { query: { fields: "user" } },
  },
  facets: [accountIdentityFacet("google")],
};
