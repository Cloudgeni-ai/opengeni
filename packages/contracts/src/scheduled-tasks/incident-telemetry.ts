import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { ResourceRef } from "../files/resources";
import { Permission } from "../permissions";
import { FirstPartyMcpToolName } from "../tools/first-party-tools";
import { SessionMcpServerId } from "../tools/tool-refs";
import { EnvironmentVariableName } from "../workspaces/environment-variables";

export const IncidentTelemetryExecutionClass = /* @__PURE__ */ defineSchema(() =>
  z.literal("incident_telemetry"),
);

export type IncidentTelemetryExecutionClass = z.infer<typeof IncidentTelemetryExecutionClass>;

const IncidentTelemetryIdentifier = /* @__PURE__ */ defineSchema(() =>
  primitives.string.trim().min(1).max(200),
);

const IncidentTelemetryMetricName = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z_:][A-Za-z0-9_:]*$/),
);

const IncidentTelemetryLabelName = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
);

export const IncidentTelemetrySeriesMetadata = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      metric: IncidentTelemetryMetricName,
      labels: z.array(IncidentTelemetryLabelName).min(1).max(64),
    })
    .strict(),
);

export type IncidentTelemetrySeriesMetadata = z.infer<typeof IncidentTelemetrySeriesMetadata>;

/**
 * A first-party tool an incident preflight may name: any but those no selection
 * holds, so adding them left every other chat's tool schemas unchanged.
 */
const IncidentTelemetryFirstPartyMcpToolName = /* @__PURE__ */ defineSchema(() =>
  FirstPartyMcpToolName.exclude(["agent_setup_plan_save", "task_set", "task_read"]),
);

export const IncidentTelemetryDataRoute = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("mcp"),
        serverId: SessionMcpServerId,
      })
      .strict(),
    z
      .object({
        kind: z.literal("first_party"),
        tool: IncidentTelemetryFirstPartyMcpToolName,
      })
      .strict(),
    z
      .object({
        kind: z.literal("vault"),
        vaultName: primitives.string.trim().min(1).max(120),
        secretNames: z.array(EnvironmentVariableName).min(1).max(100),
      })
      .strict(),
    z
      .object({
        kind: z.literal("rig_credential_hook"),
        credentialHookId: IncidentTelemetryIdentifier,
      })
      .strict(),
  ]),
);

export type IncidentTelemetryDataRoute = z.infer<typeof IncidentTelemetryDataRoute>;

export const IncidentTelemetryPreflight = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      // These are exact selected resource refs, not discovery hints. The core
      // validator requires every entry to already be present in agentConfig.
      requiredResources: z.array(ResourceRef).max(100).default([]),
      requiredMcpServerIds: z.array(SessionMcpServerId).max(64).default([]),
      requiredFirstPartyMcpTools: z
        .array(IncidentTelemetryFirstPartyMcpToolName)
        .max(100)
        .default([]),
      requiredFirstPartyMcpPermissions: z.array(Permission).max(100).default([]),
      requiredRig: z
        .object({
          name: primitives.string.trim().min(1).max(120),
          credentialHookIds: z.array(IncidentTelemetryIdentifier).max(50).default([]),
        })
        .strict()
        .nullable()
        .default(null),
      // Names only. The dispatch preflight never reads or decrypts values.
      requiredVaultNames: z.array(primitives.string.trim().min(1).max(120)).max(25).default([]),
      requiredSecretNames: z.array(EnvironmentVariableName).max(100).default([]),
      dataSource: z
        .object({
          kind: z.literal("prometheus"),
          // Exposition endpoints such as /metrics are deliberately excluded.
          queryPath: z.enum(["/api/v1/query", "/api/v1/query_range"]),
          workspaceLabel: IncidentTelemetryLabelName,
          // Exact non-workspace labels whose values come from the validated
          // structured alert occurrence and bound every telemetry query.
          alertSelectorLabels: z.array(IncidentTelemetryLabelName).min(1).max(16),
          route: IncidentTelemetryDataRoute,
          requiredSeries: z.array(IncidentTelemetrySeriesMetadata).min(1).max(100),
          availableSeries: z.array(IncidentTelemetrySeriesMetadata).min(1).max(500),
        })
        .strict(),
    })
    .strict()
    .superRefine((value, context) => {
      for (const [index, label] of value.dataSource.alertSelectorLabels.entries()) {
        if (label === value.dataSource.workspaceLabel) {
          context.addIssue({
            code: "custom",
            path: ["dataSource", "alertSelectorLabels", index],
            message: "alert selector labels must be non-workspace labels",
          });
        }
      }
      for (const [index, series] of value.dataSource.requiredSeries.entries()) {
        if (!series.labels.includes(value.dataSource.workspaceLabel)) {
          context.addIssue({
            code: "custom",
            path: ["dataSource", "requiredSeries", index, "labels"],
            message: "required incident series must include the workspace label",
          });
        }
        for (const label of value.dataSource.alertSelectorLabels) {
          if (!series.labels.includes(label)) {
            context.addIssue({
              code: "custom",
              path: ["dataSource", "requiredSeries", index, "labels"],
              message: "required incident series must include every alert selector label",
            });
          }
        }
      }
    }),
);

export type IncidentTelemetryPreflight = z.infer<typeof IncidentTelemetryPreflight>;
