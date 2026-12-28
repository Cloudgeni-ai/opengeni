import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { CapabilityComponentOwner } from "../installed-skills/sources";
import { IntegrationInstanceKey } from "../integration-instance-key";

export const IntegrationDefinitionProvenance = /* @__PURE__ */ defineSchema(() =>
  z.enum(["curated", "workspace"]),
);

export type IntegrationDefinitionProvenance = z.infer<typeof IntegrationDefinitionProvenance>;

export const IntegrationFacetKey = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(200)
    .regex(/^[a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?$/),
);

export type IntegrationFacetKey = z.infer<typeof IntegrationFacetKey>;

export const IntegrationFacetKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["tools", "knowledge_source", "inbound_trigger", "delivery_destination", "identity_link"]),
);

export type IntegrationFacetKind = z.infer<typeof IntegrationFacetKind>;

export const IntegrationFacetStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["active", "paused", "needs_attention", "disabled"]),
);

export type IntegrationFacetStatus = z.infer<typeof IntegrationFacetStatus>;

const IntegrationFacetJsonObject = /* @__PURE__ */ defineSchema(() =>
  z.record(primitives.string, z.unknown()).superRefine((value, ctx) => {
    let serialized: string;
    try {
      serialized = JSON.stringify(value);
    } catch {
      ctx.addIssue({ code: "custom", message: "must be JSON serializable" });
      return;
    }
    if (new TextEncoder().encode(serialized).byteLength > 131_072) {
      ctx.addIssue({
        code: "custom",
        message: "must not exceed 131072 UTF-8 bytes",
      });
    }
  }),
);

export const IntegrationFacetDefinitionSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      facetKey: IntegrationFacetKey,
      kind: IntegrationFacetKind.exclude(["tools"]),
      configSchema: IntegrationFacetJsonObject,
      capabilities: IntegrationFacetJsonObject,
    })
    .strict(),
);

export type IntegrationFacetDefinitionSummary = z.infer<typeof IntegrationFacetDefinitionSummary>;

/**
 * Presentation-only consent copy for an integration or connector. Never grants
 * a scope, selects a connection, or replaces server-side authorization; the UI
 * falls back to generic copy for any omitted field.
 */
export const IntegrationPresentation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      providerName: z.string().min(1).max(120).optional(),
      icon: z.enum(["calendar", "cloud", "contacts", "files", "mail"]).optional(),
      introduction: z.string().min(1).max(500).optional(),
      capabilities: z
        .array(
          z
            .object({
              title: z.string().min(1).max(160),
              description: z.string().min(1).max(500),
            })
            .strict(),
        )
        .max(8)
        .optional(),
      permissionSummary: z.string().min(1).max(500).optional(),
      scopeLabels: z
        .record(
          z.string().min(1).max(1024),
          z
            .object({
              label: z.string().min(1).max(160),
              description: z.string().min(1).max(500),
            })
            .strict(),
        )
        .optional(),
    })
    .strict(),
);

export type IntegrationPresentation = z.infer<typeof IntegrationPresentation>;

export const IntegrationDefinitionSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: z.string().min(1).max(128),
      name: z.string().min(1).max(200),
      summary: z.string().min(1).max(1000),
      protocol: z.literal("openapi"),
      provider: z
        .object({
          id: z.enum(["google", "microsoft"]),
          domain: z.string().min(1).max(253),
        })
        .strict(),
      authentication: z
        .object({
          kind: z.literal("oauth2"),
          scopes: z.array(z.string().min(1).max(1024)).max(256),
        })
        .strict(),
      presentation: IntegrationPresentation.optional(),
      facets: z.array(IntegrationFacetDefinitionSummary).max(128),
    })
    .strict(),
);

export type IntegrationDefinitionSummary = z.infer<typeof IntegrationDefinitionSummary>;

export const ListIntegrationDefinitionsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ definitions: z.array(IntegrationDefinitionSummary).max(128) }).strict(),
);

export type ListIntegrationDefinitionsResponse = z.infer<typeof ListIntegrationDefinitionsResponse>;

export const IntegrationFacetBindingSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      facetKey: IntegrationFacetKey,
      kind: IntegrationFacetKind.exclude(["tools"]),
      bindingKey: IntegrationInstanceKey,
      displayName: z.string().min(1).max(200),
      connectionId: primitives.nullableUuid,
      status: IntegrationFacetStatus,
      config: IntegrationFacetJsonObject,
      version: primitives.positiveInteger,
      hasCursor: primitives.boolean,
      lastSuccessAt: primitives.string.datetime({ offset: true }).nullable(),
      lastErrorCode: z.string().min(1).max(120).nullable(),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
      directlyOwned: primitives.boolean,
      owners: z.array(CapabilityComponentOwner),
      /**
       * Whether the viewer may remove it: integration admins remove anything,
       * a member only what they added. Older servers omit it.
       */
      canRemove: primitives.boolean.optional(),
    })
    .strict(),
);

export type IntegrationFacetBindingSummary = z.infer<typeof IntegrationFacetBindingSummary>;

export const IntegrationInstanceFacetsResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilityId: z.string().min(1).max(512),
      instanceKey: IntegrationInstanceKey,
      providerDomain: z.string().min(1).max(253),
      connectionId: primitives.nullableUuid,
      facets: z
        .array(
          z
            .object({
              definition: IntegrationFacetDefinitionSummary,
              binding: IntegrationFacetBindingSummary.nullable(),
            })
            .strict(),
        )
        .max(128),
    })
    .strict(),
);

export type IntegrationInstanceFacetsResponse = z.infer<typeof IntegrationInstanceFacetsResponse>;

export const UpsertIntegrationFacetRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      displayName: z.string().min(1).max(200),
      config: IntegrationFacetJsonObject.default({}),
      expectedVersion: z.number().int().positive().optional(),
      idempotencyKey: primitives.uuid,
    })
    .strict(),
);

export type UpsertIntegrationFacetRequest = z.infer<typeof UpsertIntegrationFacetRequest>;

export const MutateIntegrationFacetRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedVersion: primitives.positiveInteger,
      idempotencyKey: primitives.uuid,
    })
    .strict(),
);

export type MutateIntegrationFacetRequest = z.infer<typeof MutateIntegrationFacetRequest>;

export const IntegrationFacetMutationResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilityId: z.string().min(1).max(512),
      instanceKey: IntegrationInstanceKey,
      facetKey: IntegrationFacetKey,
      status: z.enum(["configured", "paused", "active"]),
      binding: IntegrationFacetBindingSummary,
    })
    .strict(),
);

export type IntegrationFacetMutationResult = z.infer<typeof IntegrationFacetMutationResult>;

export const IntegrationFacetRemovalResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      capabilityId: z.string().min(1).max(512),
      instanceKey: IntegrationInstanceKey,
      facetKey: IntegrationFacetKey,
      status: z.enum(["not_configured", "removed", "retained_by_other_owners"]),
      binding: IntegrationFacetBindingSummary.nullable(),
      remainingOwners: z.array(CapabilityComponentOwner),
    })
    .strict(),
);

export type IntegrationFacetRemovalResult = z.infer<typeof IntegrationFacetRemovalResult>;
