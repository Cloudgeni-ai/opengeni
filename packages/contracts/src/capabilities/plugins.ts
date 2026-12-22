import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { defineSkillContractSchema } from "../installed-skills/session-skills";
import { IntegrationInstanceKey } from "../integration-instance-key";
import { IntegrationSource } from "../integration-sources";
import { SkillPublicationReceipt, SkillSourceReleaseReceipt, SkillWriteReceipt } from "../skills";
import { SessionMcpServerId } from "../tools/tool-refs";

const PluginComponentKey = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?$/),
);

export const PluginManifest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      schemaVersion: z.literal(1),
      pluginKey: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?$/),
      version: z.string().min(1).max(128),
      name: z.string().min(1).max(200),
      description: z.string().max(4000).default(""),
      category: z.string().min(1).max(100).default("plugins"),
      tags: z.array(z.string().min(1).max(100)).max(64).default([]),
      components: z
        .array(
          z.discriminatedUnion("kind", [
            z
              .object({
                key: PluginComponentKey,
                kind: z.literal("skill"),
                url: z.string().url(),
              })
              .strict(),
            z
              .object({
                key: PluginComponentKey,
                kind: z.literal("integration"),
                source: IntegrationSource,
              })
              .strict(),
            z
              .object({
                key: PluginComponentKey,
                kind: z.literal("mcp"),
                serverId: SessionMcpServerId,
              })
              .strict(),
          ]),
        )
        .min(1)
        .max(64),
    })
    .strict()
    .superRefine((manifest, context) => {
      const seen = new Set<string>();
      for (const [index, component] of manifest.components.entries()) {
        if (seen.has(component.key)) {
          context.addIssue({
            code: "custom",
            message: "Plugin component keys must be unique",
            path: ["components", index, "key"],
          });
        }
        seen.add(component.key);
      }
    }),
);

export type PluginManifest = z.infer<typeof PluginManifest>;

export const PluginComponentBinding = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      connectionId: primitives.optionalUuid,
      instanceKey: IntegrationInstanceKey.optional(),
      displayName: z.string().min(1).max(200).optional(),
    })
    .strict(),
);

export type PluginComponentBinding = z.infer<typeof PluginComponentBinding>;

export const PreviewPluginRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      url: z.string().url().max(2048),
      bindings: z.record(PluginComponentKey, PluginComponentBinding).default({}),
    })
    .strict(),
);

export type PreviewPluginRequest = z.infer<typeof PreviewPluginRequest>;

export const PluginComponentPreview = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      key: PluginComponentKey,
      kind: z.enum(["skill", "integration", "mcp"]),
      name: z.string().min(1).max(200),
      capabilityId: z.string().min(1).max(512),
      digest: primitives.string.regex(/^[0-9a-f]{64}$/),
      connectionRequired: primitives.boolean,
      connectionId: primitives.nullableUuid,
      instanceKey: IntegrationInstanceKey.nullable(),
      displayName: z.string().min(1).max(200).nullable(),
      facts: z.record(primitives.string, z.unknown()),
    })
    .strict(),
);

export type PluginComponentPreview = z.infer<typeof PluginComponentPreview>;

export const PluginUpdateDiff = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      fromVersion: primitives.nullableString,
      toVersion: primitives.nonEmptyString,
      added: z.array(PluginComponentKey),
      removed: z.array(PluginComponentKey),
      changed: z.array(PluginComponentKey),
      unchanged: z.array(PluginComponentKey),
    })
    .strict(),
);

export type PluginUpdateDiff = z.infer<typeof PluginUpdateDiff>;

export const PluginPreview = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sourceUrl: z.string().url(),
      manifest: PluginManifest,
      manifestDigest: primitives.string.regex(/^[0-9a-f]{64}$/),
      installed: primitives.boolean,
      installationVersion: z.number().int().positive().nullable(),
      components: z.array(PluginComponentPreview).min(1).max(64),
      diff: PluginUpdateDiff,
    })
    .strict(),
);

export type PluginPreview = z.infer<typeof PluginPreview>;

export const InstallPluginRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      url: z.string().url().max(2048),
      expectedManifestDigest: primitives.string.regex(/^[0-9a-f]{64}$/),
      expectedComponents: z
        .array(
          z
            .object({
              key: PluginComponentKey,
              digest: primitives.string.regex(/^[0-9a-f]{64}$/),
            })
            .strict(),
        )
        .min(1)
        .max(64),
      bindings: z.record(PluginComponentKey, PluginComponentBinding).default({}),
      idempotencyKey: primitives.uuid,
      expectedInstallationVersion: z.number().int().positive().optional(),
    })
    .strict(),
);

export type InstallPluginRequest = z.infer<typeof InstallPluginRequest>;

export const InstalledPlugin = /* @__PURE__ */ defineSkillContractSchema(() =>
  z
    .object({
      skillWrites: z.array(SkillWriteReceipt).optional(),
      skillPublications: z.array(SkillPublicationReceipt).optional(),
      skillReleases: z.array(SkillSourceReleaseReceipt).optional(),
      pluginKey: primitives.nonEmptyString,
      version: primitives.nonEmptyString,
      pluginId: primitives.uuid,
      pluginVersionId: primitives.uuid,
      pluginInstallationId: primitives.uuid,
      installationVersion: primitives.positiveInteger,
      componentCount: primitives.positiveInteger,
      status: z.literal("installed"),
    })
    .strict(),
);

export type InstalledPlugin = z.infer<typeof InstalledPlugin>;

export const PluginInstallationSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      pluginKey: z.string().min(1).max(200),
      version: z.string().min(1).max(128),
      name: z.string().min(1).max(200),
      description: z.string().max(4000),
      category: z.string().min(1).max(100),
      tags: z.array(z.string().min(1).max(100)).max(64),
      logoUrl: z.string().url().max(2048).nullable().optional(),
      sourceUrl: z.string().url().max(2048).nullable(),
      manifestDigest: primitives.string.regex(/^[0-9a-f]{64}$/),
      installationVersion: primitives.positiveInteger,
      componentCount: z.number().int().nonnegative().max(64),
      status: z.enum(["active", "needs_attention"]),
      installedAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
      /**
       * Whether the viewer may remove it: integration admins remove anything,
       * a member only what they added. Older servers omit it.
       */
      canRemove: primitives.boolean.optional(),
    })
    .strict(),
);

export type PluginInstallationSummary = z.infer<typeof PluginInstallationSummary>;

export const ListInstalledPluginsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ plugins: z.array(PluginInstallationSummary).max(1000) }).strict(),
);

export type ListInstalledPluginsResponse = z.infer<typeof ListInstalledPluginsResponse>;

export const PluginUninstallComponentImpact = /* @__PURE__ */ defineSchema(() =>
  z.object({
    capabilityId: primitives.nonEmptyString,
    kind: z.enum(["skill", "integration", "mcp"]),
    retainedByOtherOwners: primitives.boolean,
    name: primitives.nonEmptyString,
    disposition: z.enum(["removed", "retained", "inactive"]),
    retentionReasons: z.array(
      z.enum(["other_owners", "customized", "re_scoped", "registry_unavailable"]),
    ),
    remainingOwners: z.array(
      z.object({
        kind: z.enum(["direct", "plugin", "migration"]),
        name: primitives.nonEmptyString,
      }),
    ),
    skillId: primitives.optionalUuid,
  }),
);

export type PluginUninstallComponentImpact = z.infer<typeof PluginUninstallComponentImpact>;

export const PluginUninstallPreview = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      pluginKey: primitives.nonEmptyString,
      installed: primitives.boolean,
      version: primitives.nullableString,
      installationVersion: z.number().int().positive().nullable(),
      previewToken: primitives.string.regex(/^[0-9a-f]{64}$/).optional(),
      components: z.array(PluginUninstallComponentImpact),
    })
    .strict(),
);

export type PluginUninstallPreview = z.infer<typeof PluginUninstallPreview>;

export const PluginUninstallPreviewConflict = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      code: z.literal("plugin_uninstall_preview_changed"),
      message: primitives.nonEmptyString,
      preview: PluginUninstallPreview,
    })
    .strict(),
);

export type PluginUninstallPreviewConflict = z.infer<typeof PluginUninstallPreviewConflict>;

export const UninstallPluginRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      expectedInstallationVersion: primitives.positiveInteger,
      expectedPreviewToken: primitives.string.regex(/^[0-9a-f]{64}$/).optional(),
      idempotencyKey: primitives.uuid,
    })
    .strict(),
);

export type UninstallPluginRequest = z.infer<typeof UninstallPluginRequest>;

export const UninstallPluginResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      skillReleases: z.array(SkillSourceReleaseReceipt).optional(),
      pluginKey: primitives.nonEmptyString,
      status: z.enum(["not_installed", "uninstalled"]),
      retainedComponents: z.array(primitives.nonEmptyString),
    })
    .strict(),
);

export type UninstallPluginResult = z.infer<typeof UninstallPluginResult>;
