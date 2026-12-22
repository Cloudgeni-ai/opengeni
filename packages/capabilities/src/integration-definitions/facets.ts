import type { IntegrationFacetDefinition } from "./types";

export const accountIdentityFacet = (
  provider: "google" | "microsoft",
): IntegrationFacetDefinition => ({
  facetKey: "account-identity",
  kind: "identity_link",
  configSchema: { type: "object", properties: {}, additionalProperties: false },
  capabilities: {
    provider,
    connectionRequired: true,
    identity: "connected_account",
  },
});

export const mailboxFacets = (
  provider: "microsoft-outlook-mail",
): readonly IntegrationFacetDefinition[] => [
  {
    facetKey: "mail-inbox",
    kind: "inbound_trigger",
    configSchema: {
      type: "object",
      properties: {
        folder: { type: "string", minLength: 1, maxLength: 256 },
        unreadOnly: { type: "boolean" },
      },
      additionalProperties: false,
    },
    capabilities: {
      provider,
      connectionRequired: true,
      delivery: "poll",
      cursor: "delta_link",
    },
  },
  {
    facetKey: "mail-delivery",
    kind: "delivery_destination",
    configSchema: {
      type: "object",
      properties: {
        fromAlias: { type: "string", minLength: 1, maxLength: 512 },
        saveToSent: { type: "boolean" },
      },
      additionalProperties: false,
    },
    capabilities: {
      provider,
      connectionRequired: true,
      delivery: "email",
    },
  },
  accountIdentityFacet("microsoft"),
];
