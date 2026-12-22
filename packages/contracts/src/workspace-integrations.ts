import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { secretValue } from "./secret-value";
import { z } from "zod";
import {
  NotificationFact,
  NotificationLink,
  NotificationUndeliveredReason,
  NotificationUrgency,
} from "./notifications/notifications";
import { TurnUsage } from "./sessions/turns";
import { type TurnInitiator, type TurnInitiatorContext } from "./access/principals";

import {
  OPENGENI_WEBHOOK_TEST_EVENT_TYPE,
  WORKSPACE_WEBHOOK_EVENT_TYPES,
} from "./workspace-integration-wire";
import { NotificationOrigin } from "./notification-origin-schema";
import {
  UsageAllowancePeriod,
  UsageAllowanceStatus,
  UsageAllowanceWindow,
} from "./usage-allowances";

export * from "./workspace-integration-wire";

/**
 * Workspace integration primitives for embedding hosts: signed outbound
 * webhooks and one signed HTTP credential provider per workspace. Both
 * directions share one signature scheme so a host verifies every Opengeni
 * request with the same helper.
 */

export const WorkspaceWebhookEventType = /* @__PURE__ */ defineSchema(() =>
  z.enum(WORKSPACE_WEBHOOK_EVENT_TYPES),
);
export type WorkspaceWebhookEventType = z.infer<typeof WorkspaceWebhookEventType>;

export const WORKSPACE_WEBHOOK_LIMIT_PER_WORKSPACE = 10;
export const ORGANIZATION_WEBHOOK_LIMIT_PER_ORGANIZATION = 10;

/** Scoping convenience, never authority. Null means all non-personal workspaces. */
export const IntegrationWorkspaceFilter = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      externalSource: z
        .string()
        .min(1)
        .max(200)
        .refine(
          (value) =>
            !value.includes("\0") &&
            !/[\uD800-\uDFFF]/u.test(value) &&
            new TextEncoder().encode(value).byteLength <= 200,
          "External source must be valid PostgreSQL text of at most 200 UTF-8 bytes",
        ),
    })
    .strict(),
);
export type IntegrationWorkspaceFilter = z.infer<typeof IntegrationWorkspaceFilter>;

/** Informational attribution only. It never supplies or changes authorization. */
export const InitiatingHuman = /* @__PURE__ */ defineSchema(() =>
  z.object({
    subjectId: primitives.string,
    externalIdentity: z
      .object({ source: primitives.string, externalId: primitives.string })
      .nullable(),
  }),
);
export type InitiatingHuman = z.infer<typeof InitiatingHuman>;

const HttpUrl = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(8)
    .max(2048)
    .url()
    .refine((value) => /^https?:\/\//i.test(value), "URL must use http or https"),
);

const EventTypes = /* @__PURE__ */ defineSchema(() =>
  z
    .array(WorkspaceWebhookEventType)
    .min(1)
    .max(WORKSPACE_WEBHOOK_EVENT_TYPES.length)
    .transform((types) => [...new Set(types)]),
);

export const WorkspaceWebhook = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      workspaceId: primitives.uuid,
      url: primitives.string,
      eventTypes: z.array(WorkspaceWebhookEventType),
      enabled: primitives.boolean,
      description: primitives.nullableString,
      createdAt: primitives.string,
      updatedAt: primitives.string,
    })
    .strict(),
);
export type WorkspaceWebhook = z.infer<typeof WorkspaceWebhook>;

export const CreateWorkspaceWebhookRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      url: HttpUrl,
      eventTypes: EventTypes,
      enabled: primitives.optionalBoolean,
      description: primitives.string.trim().max(500).nullable().optional(),
    })
    .strict(),
);
export type CreateWorkspaceWebhookRequest = z.input<typeof CreateWorkspaceWebhookRequest>;

/** The signing secret is returned exactly once, at creation. */
export const CreateWorkspaceWebhookResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ webhook: WorkspaceWebhook, secret: primitives.string }).strict(),
);
export type CreateWorkspaceWebhookResponse = z.infer<typeof CreateWorkspaceWebhookResponse>;

export const UpdateWorkspaceWebhookRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      url: HttpUrl.optional(),
      eventTypes: EventTypes.optional(),
      enabled: primitives.optionalBoolean,
      description: primitives.string.trim().max(500).nullable().optional(),
    })
    .strict(),
);
export type UpdateWorkspaceWebhookRequest = z.input<typeof UpdateWorkspaceWebhookRequest>;

export const ListWorkspaceWebhooksResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ webhooks: z.array(WorkspaceWebhook) }).strict(),
);
export type ListWorkspaceWebhooksResponse = z.infer<typeof ListWorkspaceWebhooksResponse>;

/**
 * Organization webhooks fan out session and recording events; usage and agent
 * call events are per-workspace.
 */
export const OrganizationWebhookEventType = WorkspaceWebhookEventType.exclude([
  "usage.threshold_reached",
  "usage.exhausted",
  "usage.period_reset",
  "session.agentCall.ringing",
  "session.agentCall.settled",
  "app.record.added",
  "app.record.changed",
  "app.record.removed",
  "app.sql.changed",
]);
export type OrganizationWebhookEventType = z.infer<typeof OrganizationWebhookEventType>;
const OrganizationEventTypes = /* @__PURE__ */ defineSchema(() =>
  z
    .array(WorkspaceWebhookEventType)
    .min(1)
    .max(WorkspaceWebhookEventType.options.length)
    .refine((types) => types.every((type) => !type.startsWith("usage.")), {
      message:
        "Organization webhooks accept session events only; subscribe to usage events on a workspace webhook.",
    })
    .refine((types) => types.every((type) => !type.startsWith("app.")), {
      message:
        "Organization webhooks accept session events only; subscribe to app events on a workspace webhook.",
    })
    .transform((types) => [...new Set(types)]),
);

export const OrganizationWebhook = /* @__PURE__ */ defineSchema(() =>
  WorkspaceWebhook.omit({ workspaceId: true }).extend({
    organizationId: primitives.uuid,
    eventTypes: z
      .array(WorkspaceWebhookEventType)
      .refine((types) => types.every((type) => !type.startsWith("usage.")), {
        message:
          "Organization webhooks accept session events only; subscribe to usage events on a workspace webhook.",
      }),
    workspaceFilter: IntegrationWorkspaceFilter.nullable(),
    /** Shared workspaces whose events it receives; null is every one. Never Personal ones. */
    allowedWorkspaceIds: z.array(primitives.uuid).nullable(),
  }),
);
export type OrganizationWebhook = z.infer<typeof OrganizationWebhook>;

/** Picked shared workspaces; null is every shared workspace. */
const OrganizationIntegrationWorkspaceIds = /* @__PURE__ */ defineSchema(() =>
  z.array(primitives.uuid).max(500).nullable(),
);

export const CreateOrganizationWebhookRequest = /* @__PURE__ */ defineSchema(() =>
  CreateWorkspaceWebhookRequest.extend({
    eventTypes: OrganizationEventTypes,
    workspaceFilter: IntegrationWorkspaceFilter.nullable(),
    /** Omitted or null: every shared workspace the filter allows. */
    allowedWorkspaceIds: OrganizationIntegrationWorkspaceIds.optional(),
  }),
);
export type CreateOrganizationWebhookRequest = z.input<typeof CreateOrganizationWebhookRequest>;

export const UpdateOrganizationWebhookRequest = /* @__PURE__ */ defineSchema(() =>
  UpdateWorkspaceWebhookRequest.extend({
    eventTypes: OrganizationEventTypes.optional(),
    /** Explicit on every update: null covers all non-personal workspaces. */
    workspaceFilter: IntegrationWorkspaceFilter.nullable(),
    /** Omitted keeps the stored list; null is every shared workspace. */
    allowedWorkspaceIds: OrganizationIntegrationWorkspaceIds.optional(),
  }),
);
export type UpdateOrganizationWebhookRequest = z.input<typeof UpdateOrganizationWebhookRequest>;

export const CreateOrganizationWebhookResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ webhook: OrganizationWebhook, secret: primitives.string }).strict(),
);
export type CreateOrganizationWebhookResponse = z.infer<typeof CreateOrganizationWebhookResponse>;

export const ListOrganizationWebhooksResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ webhooks: z.array(OrganizationWebhook) }).strict(),
);
export type ListOrganizationWebhooksResponse = z.infer<typeof ListOrganizationWebhooksResponse>;

export const WorkspaceWebhookDeliveryStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["pending", "delivered", "failed"]),
);
export type WorkspaceWebhookDeliveryStatus = z.infer<typeof WorkspaceWebhookDeliveryStatus>;

export const WorkspaceWebhookDelivery = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      webhookId: primitives.uuid,
      eventId: primitives.uuid,
      eventType: primitives.string,
      status: WorkspaceWebhookDeliveryStatus,
      attempts: z.number().int(),
      lastStatus: z.number().int().nullable(),
      lastError: primitives.nullableString,
      nextAttemptAt: primitives.nullableString,
      deliveredAt: primitives.nullableString,
      failedAt: primitives.nullableString,
      createdAt: primitives.string,
    })
    .strict(),
);
export type WorkspaceWebhookDelivery = z.infer<typeof WorkspaceWebhookDelivery>;

export const ListWorkspaceWebhookDeliveriesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ deliveries: z.array(WorkspaceWebhookDelivery) }).strict(),
);
export type ListWorkspaceWebhookDeliveriesResponse = z.infer<
  typeof ListWorkspaceWebhookDeliveriesResponse
>;

export const OrganizationWebhookDelivery = WorkspaceWebhookDelivery;
export type OrganizationWebhookDelivery = z.infer<typeof OrganizationWebhookDelivery>;
export const ListOrganizationWebhookDeliveriesResponse = ListWorkspaceWebhookDeliveriesResponse;
export type ListOrganizationWebhookDeliveriesResponse = z.infer<
  typeof ListOrganizationWebhookDeliveriesResponse
>;

/**
 * The body POSTed to a webhook endpoint. Lifecycle events identify what
 * changed; notification events also include their bounded display content.
 */
export const SessionWorkspaceWebhookEvent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    lane: z.enum(["organization", "workspace"]).default("workspace"),
    id: primitives.uuid,
    type: primitives.string,
    workspaceId: primitives.uuid,
    /** Present on new deliveries; optional for receivers of pre-upgrade deliveries. */
    workspace: z
      .object({
        id: primitives.uuid,
        externalSource: primitives.nullableString,
        externalId: primitives.nullableString,
      })
      .optional(),
    sessionId: primitives.uuid,
    turnId: primitives.nullableUuid,
    sequence: z.number().int(),
    occurredAt: primitives.string,
    initiatingHuman: InitiatingHuman.nullable().optional(),
    data: z
      .object({
        status: z.string().optional(),
        reason: z.string().optional(),
        /** Notification fields are optional for pre-upgrade thin deliveries. */
        key: z.string().optional(),
        title: z.string().optional(),
        subtitle: z.string().optional(),
        body: z.string().optional(),
        facts: z.array(z.lazy(() => NotificationFact)).optional(),
        link: z.lazy(() => NotificationLink).optional(),
        urgency: z.lazy(() => NotificationUrgency).optional(),
        replaced: primitives.optionalBoolean,
        /**
         * `session.notification.posted`: the Opengeni subject it is for. A
         * notice to the person the session works for names that person (the
         * turn's initiating human, or outside a turn the session's person),
         * like the inbox; absent when it is for nobody. On `withdrawn`, only
         * a targeted withdrawal names one; without it every copy goes.
         */
        recipientSubjectId: z.string().optional(),
        /** Who it comes from: the person the session works for. */
        sender: z.object({ subjectId: primitives.string, label: primitives.string }).optional(),
        /** Present when Opengeni notified no one, so the receiver may deliver it. */
        undeliveredReason: z.lazy(() => NotificationUndeliveredReason).optional(),
        /**
         * `session.notification.posted` and `.withdrawn`: who wrote the
         * notification. `{ kind: "agent" }` is an agent's own notice;
         * `{ kind: "platform", type, facts }` is one Opengeni wrote about its
         * own workings, in English, built from `facts`. Relay a platform
         * notice only for a `type` in NOTIFICATION_PLATFORM_ORIGIN_TYPES (in
         * your own words, from its facts) and treat any other type as not
         * relayable. A withdrawal carries the origin of what it withdraws.
         * Absent on deliveries from before it existed.
         */
        origin: NotificationOrigin.optional(),
        /** `session.agentCall.*`: the call, so a product can ring its own app. */
        callId: z.string().optional(),
        calleeSubjectId: z.string().optional(),
        callerLabel: z.string().optional(),
        ringUntil: z.string().optional(),
        outcome: z.enum(["answered", "declined", "missed", "cancelled"]).optional(),
        /**
         * Turn events (`turn.completed`, `turn.failed`, `turn.cancelled`,
         * `turn.superseded`): the Opengeni credits the turn charged, as on
         * the event's payload. Absent on deliveries from before it existed.
         */
        usage: z.lazy(() => TurnUsage).optional(),
      })
      .passthrough(),
  }),
);
export type SessionWorkspaceWebhookEvent = z.infer<typeof SessionWorkspaceWebhookEvent>;
/** Workspace allowance events have no synthetic session or turn identity.
 * Optional null context fields let transport adapters share an envelope. */
export const WorkspaceUsageWebhookEvent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    lane: z.literal("workspace").default("workspace"),
    id: primitives.uuid,
    type: z.enum(["usage.threshold_reached", "usage.exhausted", "usage.period_reset"]),
    workspaceId: primitives.uuid,
    workspace: z
      .object({
        id: primitives.uuid,
        externalSource: primitives.nullableString,
        externalId: primitives.nullableString,
      })
      .optional(),
    sessionId: z.null().optional(),
    turnId: z.null().optional(),
    sequence: z.number().int().nonnegative().optional(),
    occurredAt: primitives.string,
    data: z
      .object({
        scope: z.enum(["workspace", "member"]).optional(),
        subjectId: z.string().nullable().optional(),
        threshold: z.number().finite().optional(),
        fraction: z.number().finite().nullable().optional(),
        resetsAt: z.string().nullable().optional(),
        status: UsageAllowanceStatus.optional(),
        period: z.union([UsageAllowanceWindow, UsageAllowancePeriod, z.literal("*")]).optional(),
      })
      .passthrough(),
  }),
);
export type WorkspaceUsageWebhookEvent = z.infer<typeof WorkspaceUsageWebhookEvent>;
/**
 * App data changes (workspace webhooks only): a record added, changed or
 * removed in an App's collection, or an App SQL write. `data.record` carries
 * the record when everyone who can open the App may read it and it is small;
 * otherwise `recordWithheld` or `recordTruncated` is set.
 */
export const WorkspaceAppWebhookEvent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    lane: z.literal("workspace").default("workspace"),
    id: primitives.uuid,
    type: z.enum([
      "app.record.added",
      "app.record.changed",
      "app.record.removed",
      "app.sql.changed",
    ]),
    workspaceId: primitives.uuid,
    workspace: z
      .object({
        id: primitives.uuid,
        externalSource: primitives.nullableString,
        externalId: primitives.nullableString,
      })
      .optional(),
    sessionId: z.null().optional(),
    turnId: z.null().optional(),
    occurredAt: primitives.string,
    data: z
      .object({
        appId: primitives.uuid,
        collection: z.string().optional(),
        change: z.enum(["added", "changed", "removed"]).optional(),
        recordId: z.string().optional(),
        recordKey: z.string().optional(),
        version: z.number().int().optional(),
        record: z.record(z.string(), z.unknown()).optional(),
        recordWithheld: z.boolean().optional(),
        recordTruncated: z.boolean().optional(),
        query: z.string().optional(),
        rowsWritten: z.number().int().optional(),
        chainDepth: z.number().int().optional(),
        automationId: z.string().optional(),
        automationRunId: z.string().optional(),
      })
      .passthrough(),
  }),
);
export type WorkspaceAppWebhookEvent = z.infer<typeof WorkspaceAppWebhookEvent>;
/**
 * "Send test event": proves the endpoint is reachable and verifies the
 * signature. It names the workspace but no session, turn or sequence.
 */
export const WorkspaceTestWebhookEvent = /* @__PURE__ */ defineSchema(() =>
  z.object({
    lane: z.enum(["organization", "workspace"]).default("workspace"),
    id: primitives.uuid,
    type: z.literal(OPENGENI_WEBHOOK_TEST_EVENT_TYPE),
    workspaceId: primitives.uuid,
    workspace: z
      .object({
        id: primitives.uuid,
        externalSource: primitives.nullableString,
        externalId: primitives.nullableString,
      })
      .optional(),
    sessionId: z.null().optional(),
    turnId: z.null().optional(),
    occurredAt: primitives.string,
    data: z.object({ webhookId: primitives.optionalUuid }).passthrough(),
  }),
);
export type WorkspaceTestWebhookEvent = z.infer<typeof WorkspaceTestWebhookEvent>;
export const WorkspaceWebhookEvent = /* @__PURE__ */ defineSchema(() =>
  z.union([
    SessionWorkspaceWebhookEvent,
    WorkspaceUsageWebhookEvent,
    WorkspaceAppWebhookEvent,
    WorkspaceTestWebhookEvent,
  ]),
);
export type WorkspaceWebhookEvent = z.infer<typeof WorkspaceWebhookEvent>;

export const WorkspaceCredentialProvider = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      workspaceId: primitives.uuid,
      url: primitives.string,
      enabled: primitives.boolean,
      timeoutMs: z.number().int(),
      createdAt: primitives.string,
      updatedAt: primitives.string,
    })
    .strict(),
);
export type WorkspaceCredentialProvider = z.infer<typeof WorkspaceCredentialProvider>;

export const PutWorkspaceCredentialProviderRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      url: HttpUrl,
      enabled: primitives.optionalBoolean,
      timeoutMs: z.number().int().min(1000).max(30000).optional(),
    })
    .strict(),
);
export type PutWorkspaceCredentialProviderRequest = z.input<
  typeof PutWorkspaceCredentialProviderRequest
>;

/** `secret` is present only when the provider was first created. */
export const PutWorkspaceCredentialProviderResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ provider: WorkspaceCredentialProvider, secret: z.string().optional() }).strict(),
);
export type PutWorkspaceCredentialProviderResponse = z.infer<
  typeof PutWorkspaceCredentialProviderResponse
>;

export const GetWorkspaceCredentialProviderResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ provider: WorkspaceCredentialProvider.nullable() }).strict(),
);
export type GetWorkspaceCredentialProviderResponse = z.infer<
  typeof GetWorkspaceCredentialProviderResponse
>;

/**
 * The IAM role a workspace's agent commands assume. Opengeni generates
 * `externalId` when the role is first saved; put it in the role's trust policy.
 */
export const WorkspaceAwsRole = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      workspaceId: primitives.uuid,
      roleArn: primitives.string,
      externalId: primitives.string,
      region: primitives.string.nullable(),
      durationSeconds: z.number().int().nullable(),
      enabled: primitives.boolean,
      createdAt: primitives.string,
      updatedAt: primitives.string,
    })
    .strict(),
);
export type WorkspaceAwsRole = z.infer<typeof WorkspaceAwsRole>;

export const PutWorkspaceAwsRoleRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      roleArn: primitives.string
        .trim()
        .max(2048)
        .regex(/^arn:aws(?:-cn|-us-gov)?:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/u, {
          message: "Use an IAM role ARN, like arn:aws:iam::123456789012:role/opengeni-agent",
        }),
      /** AWS_REGION for agent commands and the regional STS endpoint. */
      region: primitives.string
        .trim()
        .max(64)
        .regex(/^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/u, {
          message: "Use an AWS region name, like eu-north-1",
        })
        .nullable()
        .optional(),
      /** Credential lifetime; must not exceed the role's maximum session duration. */
      durationSeconds: z.number().int().min(900).max(43200).nullable().optional(),
      enabled: primitives.optionalBoolean,
    })
    .strict(),
);
export type PutWorkspaceAwsRoleRequest = z.input<typeof PutWorkspaceAwsRoleRequest>;

/**
 * `deploymentEnabled`: OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED, which turns on
 * roles with an external ID only. Web identity roles (`…/cloud-identities/aws`)
 * work without it.
 */
export const GetWorkspaceAwsRoleResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({ awsRole: WorkspaceAwsRole.nullable(), deploymentEnabled: primitives.boolean })
    .strict(),
);
export type GetWorkspaceAwsRoleResponse = z.infer<typeof GetWorkspaceAwsRoleResponse>;

export const PutWorkspaceAwsRoleResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ awsRole: WorkspaceAwsRole }).strict(),
);
export type PutWorkspaceAwsRoleResponse = z.infer<typeof PutWorkspaceAwsRoleResponse>;

/* ----------------------------------------------------------------------------
   Workspace cloud identities (docs/credentials.md#cloud-identities). Opengeni
   signs a short-lived token for the workspace (issuer `issuer`, subject
   `subject`); each cloud trusts it and issues its own short-lived
   credentials. The AWS entry is the workspace's AWS role (also served by
   /aws-role).
   -------------------------------------------------------------------------- */

export const WorkspaceCloudIdentityAws = /* @__PURE__ */ defineSchema(() =>
  WorkspaceAwsRole.extend({
    /** `external_id`: the deployment's AWS identity calls AssumeRole; `web_identity`: AssumeRoleWithWebIdentity. */
    federation: z.enum(["external_id", "web_identity"]),
    /** The `aud` of Opengeni's token for `web_identity`. */
    audience: primitives.string,
  }).strict(),
);
export type WorkspaceCloudIdentityAws = z.infer<typeof WorkspaceCloudIdentityAws>;

export const WorkspaceCloudIdentityAzure = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      tenantId: primitives.string,
      clientId: primitives.string,
      subscriptionId: primitives.string.nullable(),
      enabled: primitives.boolean,
      /** The `aud` of Opengeni's token: the federated credential's audience. */
      audience: primitives.string,
      createdAt: primitives.string,
      updatedAt: primitives.string,
    })
    .strict(),
);
export type WorkspaceCloudIdentityAzure = z.infer<typeof WorkspaceCloudIdentityAzure>;

export const WorkspaceCloudIdentityGcp = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      workloadIdentityProvider: primitives.string,
      serviceAccountEmail: primitives.string.nullable(),
      projectId: primitives.string.nullable(),
      enabled: primitives.boolean,
      /** The `aud` of Opengeni's token: the provider's default audience. */
      audience: primitives.string,
      createdAt: primitives.string,
      updatedAt: primitives.string,
    })
    .strict(),
);
export type WorkspaceCloudIdentityGcp = z.infer<typeof WorkspaceCloudIdentityGcp>;

/** Longest cloud identity name, in characters. */
export const WORKSPACE_CLOUD_IDENTITY_NAME_MAX = 80;

/**
 * The label an agent's Can use gives "use the workspace's default": no
 * identity may be called that, so a pinned identity never looks like it.
 */
export const WORKSPACE_CLOUD_IDENTITY_DEFAULT_LABEL = "Workspace default";

/** A name as it is compared: one Unicode form, without case, outer or repeated spaces. */
export function cloudIdentityNameKey(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

/** A cloud identity's name, like "Azure read-only". */
export const WorkspaceCloudIdentityName = /* @__PURE__ */ defineSchema(() =>
  primitives.string
    .trim()
    .min(1, { message: "Name the identity" })
    .max(WORKSPACE_CLOUD_IDENTITY_NAME_MAX, {
      message: `Use at most ${WORKSPACE_CLOUD_IDENTITY_NAME_MAX} characters`,
    })
    .refine(
      (name) =>
        cloudIdentityNameKey(name) !== cloudIdentityNameKey(WORKSPACE_CLOUD_IDENTITY_DEFAULT_LABEL),
      {
        message: `"${WORKSPACE_CLOUD_IDENTITY_DEFAULT_LABEL}" is taken by the default choice. Use another name.`,
      },
    ),
);

/**
 * What every identity in `identities` adds: its id, cloud, name (the cloud's
 * own name when none was given), whether a name was given, and whether it is
 * its cloud's default, which chats and schedules without an agent choice use.
 */
const identityEntry = {
  id: primitives.uuid,
  name: primitives.string,
  /** False when `name` is only the cloud's own name, shown for an unnamed identity. */
  named: primitives.boolean,
  default: primitives.boolean,
};

export const WorkspaceCloudIdentityAwsEntry = /* @__PURE__ */ defineSchema(() =>
  WorkspaceCloudIdentityAws.extend({ ...identityEntry, cloud: z.literal("aws") }).strict(),
);
export const WorkspaceCloudIdentityAzureEntry = /* @__PURE__ */ defineSchema(() =>
  WorkspaceCloudIdentityAzure.extend({ ...identityEntry, cloud: z.literal("azure") }).strict(),
);
export const WorkspaceCloudIdentityGcpEntry = /* @__PURE__ */ defineSchema(() =>
  WorkspaceCloudIdentityGcp.extend({ ...identityEntry, cloud: z.literal("gcp") }).strict(),
);

/** One of a workspace's cloud identities; a workspace may have several per cloud. */
export const WorkspaceCloudIdentity = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("cloud", [
    WorkspaceCloudIdentityAwsEntry,
    WorkspaceCloudIdentityAzureEntry,
    WorkspaceCloudIdentityGcpEntry,
  ]),
);
export type WorkspaceCloudIdentity = z.infer<typeof WorkspaceCloudIdentity>;

export const GetWorkspaceCloudIdentitiesResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Opengeni's issuer URL for this organization; null without a public URL. */
      issuer: primitives.string.nullable(),
      /** The issuer's public key set, for clouds that take uploaded keys. */
      jwksUri: primitives.string.nullable(),
      /** The workspace's subject (`sub`) in Opengeni's token. */
      subject: primitives.string,
      /** The organization's signing key exists; the first save creates it. */
      issuerReady: primitives.boolean,
      /** OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED: `external_id` AWS roles work here. */
      awsExternalIdEnabled: primitives.boolean,
      /** Each cloud's default identity, as before more than one per cloud. */
      aws: WorkspaceCloudIdentityAws.nullable(),
      azure: WorkspaceCloudIdentityAzure.nullable(),
      gcp: WorkspaceCloudIdentityGcp.nullable(),
      /** Every identity: per cloud, the default first, then oldest first. */
      identities: z.array(WorkspaceCloudIdentity),
    })
    .strict(),
);
export type GetWorkspaceCloudIdentitiesResponse = z.infer<
  typeof GetWorkspaceCloudIdentitiesResponse
>;

export const PutWorkspaceCloudIdentityAwsRequest = /* @__PURE__ */ defineSchema(() =>
  PutWorkspaceAwsRoleRequest.extend({
    /** Defaults to the role's current federation, `external_id` for a new role. */
    federation: z.enum(["external_id", "web_identity"]).optional(),
    /** The default role's name; omitted keeps it (none for a new role). */
    name: WorkspaceCloudIdentityName.optional(),
    /** Write only if the saved identity's `updatedAt` is still this, otherwise 409, never creating one; null creates it only if none is saved. */
    expectedUpdatedAt: primitives.dateTime.nullable().optional(),
  }).strict(),
);
export type PutWorkspaceCloudIdentityAwsRequest = z.input<
  typeof PutWorkspaceCloudIdentityAwsRequest
>;

const AZURE_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export const PutWorkspaceCloudIdentityAzureRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** The Entra tenant ID (a GUID) or a verified domain. */
      tenantId: primitives.string
        .trim()
        .max(253)
        .regex(
          /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9-]+(?:\.[a-z0-9-]+)+)$/iu,
          {
            message: "Use the Entra tenant ID, like 00000000-0000-0000-0000-000000000000",
          },
        ),
      /** The app registration's application (client) ID, or a user-assigned managed identity's client ID. */
      clientId: primitives.string.trim().regex(AZURE_GUID, {
        message: "Use the application (client) ID, like 00000000-0000-0000-0000-000000000000",
      }),
      /** AZURE_SUBSCRIPTION_ID for agent commands. */
      subscriptionId: primitives.string
        .trim()
        .regex(AZURE_GUID, {
          message: "Use a subscription ID, like 00000000-0000-0000-0000-000000000000",
        })
        .nullable()
        .optional(),
      enabled: primitives.optionalBoolean,
      /** The default identity's name; omitted keeps it (none for a new identity). */
      name: WorkspaceCloudIdentityName.optional(),
      /** Write only if the saved identity's `updatedAt` is still this, otherwise 409, never creating one; null creates it only if none is saved. */
      expectedUpdatedAt: primitives.dateTime.nullable().optional(),
    })
    .strict(),
);
export type PutWorkspaceCloudIdentityAzureRequest = z.input<
  typeof PutWorkspaceCloudIdentityAzureRequest
>;

export const PutWorkspaceCloudIdentityGcpRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** `projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`. */
      workloadIdentityProvider: primitives.string
        .trim()
        .regex(
          /^projects\/\d{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/u,
          {
            message:
              "Use the provider's full name, like projects/123456789012/locations/global/workloadIdentityPools/opengeni/providers/opengeni",
          },
        ),
      /** The service account agent commands act as; omitted uses the federated principal directly. */
      serviceAccountEmail: primitives.string
        .trim()
        .max(254)
        .regex(/^[a-z0-9-]{6,30}@[a-z0-9.-]+\.iam\.gserviceaccount\.com$/u, {
          message: "Use a service account email, like agent@my-project.iam.gserviceaccount.com",
        })
        .nullable()
        .optional(),
      /** GOOGLE_CLOUD_PROJECT for agent commands. */
      projectId: primitives.string
        .trim()
        .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u, { message: "Use a project ID, like my-project" })
        .nullable()
        .optional(),
      enabled: primitives.optionalBoolean,
      /** The default identity's name; omitted keeps it (none for a new identity). */
      name: WorkspaceCloudIdentityName.optional(),
      /** Write only if the saved identity's `updatedAt` is still this, otherwise 409, never creating one; null creates it only if none is saved. */
      expectedUpdatedAt: primitives.dateTime.nullable().optional(),
    })
    .strict(),
);
export type PutWorkspaceCloudIdentityGcpRequest = z.input<
  typeof PutWorkspaceCloudIdentityGcpRequest
>;

/** The body of `PUT …/cloud-identities/{cloud}`: the shape for that cloud. */
export const PutWorkspaceCloudIdentityRequest = /* @__PURE__ */ defineSchema(() =>
  z.union([
    PutWorkspaceCloudIdentityAwsRequest,
    PutWorkspaceCloudIdentityAzureRequest,
    PutWorkspaceCloudIdentityGcpRequest,
  ]),
);
export type PutWorkspaceCloudIdentityRequest = z.input<typeof PutWorkspaceCloudIdentityRequest>;

/** The optional body of `DELETE …/cloud-identities/{cloud}`. */
export const DeleteWorkspaceCloudIdentityRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Remove only if the saved identity's `updatedAt` is still this; otherwise 409. */
      expectedUpdatedAt: primitives.dateTime.optional(),
    })
    .strict(),
);
export type DeleteWorkspaceCloudIdentityRequest = z.input<
  typeof DeleteWorkspaceCloudIdentityRequest
>;

/**
 * What `POST …/cloud-identities/{cloud}` adds to the cloud's fields: the new
 * identity's name (omitted shows the cloud's name), `default` to make it the
 * cloud's default, and `expectedUpdatedAt: null` to add it only while the
 * cloud has none (409 otherwise). A cloud's first identity is always its
 * default.
 */
const createIdentityFields = {
  name: WorkspaceCloudIdentityName.optional(),
  default: primitives.optionalBoolean,
  /** null: add it only as the cloud's first identity, otherwise 409. */
  expectedUpdatedAt: z.null().optional(),
};

export const CreateWorkspaceCloudIdentityAwsRequest = /* @__PURE__ */ defineSchema(() =>
  PutWorkspaceCloudIdentityAwsRequest.omit({ expectedUpdatedAt: true })
    .extend(createIdentityFields)
    .strict(),
);
export type CreateWorkspaceCloudIdentityAwsRequest = z.input<
  typeof CreateWorkspaceCloudIdentityAwsRequest
>;
export const CreateWorkspaceCloudIdentityAzureRequest = /* @__PURE__ */ defineSchema(() =>
  PutWorkspaceCloudIdentityAzureRequest.omit({ expectedUpdatedAt: true })
    .extend(createIdentityFields)
    .strict(),
);
export type CreateWorkspaceCloudIdentityAzureRequest = z.input<
  typeof CreateWorkspaceCloudIdentityAzureRequest
>;
export const CreateWorkspaceCloudIdentityGcpRequest = /* @__PURE__ */ defineSchema(() =>
  PutWorkspaceCloudIdentityGcpRequest.omit({ expectedUpdatedAt: true })
    .extend(createIdentityFields)
    .strict(),
);
export type CreateWorkspaceCloudIdentityGcpRequest = z.input<
  typeof CreateWorkspaceCloudIdentityGcpRequest
>;

/** The body of `POST …/cloud-identities/{cloud}`: the shape for that cloud. */
export const CreateWorkspaceCloudIdentityRequest = /* @__PURE__ */ defineSchema(() =>
  z.union([
    CreateWorkspaceCloudIdentityAwsRequest,
    CreateWorkspaceCloudIdentityAzureRequest,
    CreateWorkspaceCloudIdentityGcpRequest,
  ]),
);
export type CreateWorkspaceCloudIdentityRequest = z.input<
  typeof CreateWorkspaceCloudIdentityRequest
>;

/** The workspace's cloud identities after the create, and the new one's id. */
export const CreateWorkspaceCloudIdentityResponse = /* @__PURE__ */ defineSchema(() =>
  GetWorkspaceCloudIdentitiesResponse.extend({ identityId: primitives.uuid }).strict(),
);
export type CreateWorkspaceCloudIdentityResponse = z.infer<
  typeof CreateWorkspaceCloudIdentityResponse
>;

/**
 * What `PUT …/cloud-identities/{cloud}/{identityId}` adds: a new name, and
 * `default: true` to make it the cloud's default (the previous default stays
 * as an ordinary identity). The cloud's fields are optional; omitted ones
 * keep what is saved.
 */
const updateIdentityFields = {
  /** null clears it: the identity shows the cloud's name. */
  name: WorkspaceCloudIdentityName.nullable().optional(),
  default: z.literal(true).optional(),
  /** Write only if the identity's `updatedAt` is still this; otherwise 409. */
  expectedUpdatedAt: primitives.dateTime.optional(),
};

export const UpdateWorkspaceCloudIdentityAwsRequest = /* @__PURE__ */ defineSchema(() =>
  PutWorkspaceCloudIdentityAwsRequest.omit({ expectedUpdatedAt: true })
    .partial()
    .extend(updateIdentityFields)
    .strict(),
);
export type UpdateWorkspaceCloudIdentityAwsRequest = z.input<
  typeof UpdateWorkspaceCloudIdentityAwsRequest
>;
export const UpdateWorkspaceCloudIdentityAzureRequest = /* @__PURE__ */ defineSchema(() =>
  PutWorkspaceCloudIdentityAzureRequest.omit({ expectedUpdatedAt: true })
    .partial()
    .extend(updateIdentityFields)
    .strict(),
);
export type UpdateWorkspaceCloudIdentityAzureRequest = z.input<
  typeof UpdateWorkspaceCloudIdentityAzureRequest
>;
export const UpdateWorkspaceCloudIdentityGcpRequest = /* @__PURE__ */ defineSchema(() =>
  PutWorkspaceCloudIdentityGcpRequest.omit({ expectedUpdatedAt: true })
    .partial()
    .extend(updateIdentityFields)
    .strict(),
);
export type UpdateWorkspaceCloudIdentityGcpRequest = z.input<
  typeof UpdateWorkspaceCloudIdentityGcpRequest
>;

/** The body of `PUT …/cloud-identities/{cloud}/{identityId}`: the shape for that cloud. */
export const UpdateWorkspaceCloudIdentityRequest = /* @__PURE__ */ defineSchema(() =>
  z.union([
    UpdateWorkspaceCloudIdentityAwsRequest,
    UpdateWorkspaceCloudIdentityAzureRequest,
    UpdateWorkspaceCloudIdentityGcpRequest,
  ]),
);
export type UpdateWorkspaceCloudIdentityRequest = z.input<
  typeof UpdateWorkspaceCloudIdentityRequest
>;

/** One exchange with the cloud, as agent commands would make it. */
export const VerifyWorkspaceCloudIdentityResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      ok: primitives.boolean,
      /** What went wrong and what to fix; null when it worked. */
      message: primitives.string.nullable(),
      /**
       * The same, without the identity and trust values the settings page
       * already shows; null when it worked.
       */
      brief: primitives.string.nullable().optional(),
    })
    .strict(),
);
export type VerifyWorkspaceCloudIdentityResponse = z.infer<
  typeof VerifyWorkspaceCloudIdentityResponse
>;

/**
 * The organization's identity issuer (docs/credentials.md#private-installs):
 * its keys and whether its documents reached OPENGENI_IDENTITY_ISSUER_BUCKET.
 */
export const OrganizationIdentityIssuerKeys = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      issuer: primitives.string,
      jwksUri: primitives.string,
      /** The key that signs now. */
      signingKeyId: primitives.string,
      /** Published ahead of the next rotation, which makes it the signing key. */
      nextKeyId: primitives.string.nullable(),
      /** The key before the last rotation, still published. */
      previousKeyId: primitives.string.nullable(),
      rotatedAt: primitives.string.nullable(),
      /** The documents were written to the static location just now. */
      published: primitives.boolean,
      /** Why they were not, and what to fix; null when published or not configured. */
      message: primitives.string.nullable(),
    })
    .strict(),
);
export type OrganizationIdentityIssuerKeys = z.infer<typeof OrganizationIdentityIssuerKeys>;

export const RotateOrganizationIdentityIssuerResponse = /* @__PURE__ */ defineSchema(() =>
  OrganizationIdentityIssuerKeys.extend({
    /**
     * The next key now signs. False when the issuer had no next key yet
     * (created before rotation existed): this rotation only published one.
     */
    promoted: primitives.boolean,
  }).strict(),
);
export type RotateOrganizationIdentityIssuerResponse = z.infer<
  typeof RotateOrganizationIdentityIssuerResponse
>;

export const OrganizationCredentialProvider = /* @__PURE__ */ defineSchema(() =>
  WorkspaceCredentialProvider.omit({
    workspaceId: true,
  }).extend({
    organizationId: primitives.uuid,
    workspaceFilter: IntegrationWorkspaceFilter.nullable(),
    /** Members' Personal workspaces; `workspaceFilter` picks shared ones only. */
    allowPersonalWorkspaces: primitives.boolean,
    /** Shared workspaces it serves; null is every one. `workspaceFilter` applies on top. */
    allowedWorkspaceIds: z.array(primitives.uuid).nullable(),
  }),
);
export type OrganizationCredentialProvider = z.infer<typeof OrganizationCredentialProvider>;

export const PutOrganizationCredentialProviderRequest = /* @__PURE__ */ defineSchema(() =>
  PutWorkspaceCredentialProviderRequest.extend({
    /** Required; null explicitly covers all non-personal workspaces. PUT replaces configuration. */
    workspaceFilter: IntegrationWorkspaceFilter.nullable(),
    /** Also cover members' Personal workspaces. Defaults to false; PUT replaces configuration. */
    allowPersonalWorkspaces: primitives.optionalBoolean,
    /**
     * Shared workspaces it serves; null is every one. Unlike the other
     * fields, omitting it keeps the stored list (every one on create), so
     * an older client never widens where the provider works.
     */
    allowedWorkspaceIds: OrganizationIntegrationWorkspaceIds.optional(),
  }),
);
export type PutOrganizationCredentialProviderRequest = z.input<
  typeof PutOrganizationCredentialProviderRequest
>;

export const PutOrganizationCredentialProviderResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ provider: OrganizationCredentialProvider, secret: z.string().optional() }).strict(),
);
export type PutOrganizationCredentialProviderResponse = z.infer<
  typeof PutOrganizationCredentialProviderResponse
>;

export const GetOrganizationCredentialProviderResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ provider: OrganizationCredentialProvider.nullable() }).strict(),
);
export type GetOrganizationCredentialProviderResponse = z.infer<
  typeof GetOrganizationCredentialProviderResponse
>;

/** Exact accepted-turn provenance, never an authorization grant. */
export type CredentialProviderInitiatorContext = {
  /** Agent delegation is identified by the newest frozen `via` hop. */
  kind: "human" | "service" | "agent";
  /** Full frozen causal identity, including an accepted service's display label. */
  initiator: TurnInitiator;
  /** Unmodified accepted context, including bounded `via` and coalesced `updateIds`. */
  context: TurnInitiatorContext;
};

/** The body Opengeni POSTs to a workspace credential provider. */
export type CredentialProviderRequest = {
  type: "credentials.request";
  lane: "organization" | "workspace";
  /** Selected session-attached remote targets; providers must authorize each exact URL. */
  mcpServers: { id: string; url: string }[];
  /**
   * `test` comes from an administrator's "Test connection": it is not a run,
   * so `sessionId`, `rootSessionId`, `turnId` and `attemptId` are the nil
   * UUID. Answer it as you would a run in this workspace (Opengeni shows only
   * the names of what you return, never the values), or `not_applicable`.
   *
   * `event_subscription` signs in a workspace event source that listens to
   * an MCP server by URL. It is not a run either: the run ids are the nil
   * UUID, `mcpServers` names the one server, and `eventSubscription` names
   * the source. Return `mcp` headers for that URL, or `not_applicable`.
   */
  purpose: "provision" | "renewal" | "test" | "event_subscription";
  /** Set for, and only for, `purpose: "event_subscription"`. */
  eventSubscription?: { sourceId: string; serverUrl: string };
  forceRefresh: boolean;
  accountId: string;
  workspaceId: string;
  sessionId: string;
  rootSessionId: string;
  parentSessionId: string | null;
  turnId: string;
  attemptId: string;
  initiator: { kind: string; subjectId?: string };
  /** Informational, signed with the body. Optional only for pre-upgrade senders. */
  initiatorContext?: CredentialProviderInitiatorContext;
  initiatingHumanSubjectId: string | null;
  /** Informational, not authority. Optional only for pre-upgrade senders. */
  initiatingHuman?: InitiatingHuman | null;
  sandboxBackend: string;
  sandboxOs: string;
};

const ProviderAuthNeeded = /* @__PURE__ */ defineSchema(() =>
  z.object({
    reason: z.enum(["missing_connection", "expired", "insufficient_scope", "refresh_failed"]),
    providerDomain: z.string().optional(),
    connectionId: z.string().optional(),
    scopes: z.array(primitives.string).optional(),
    resource: z.string().optional(),
    authorizationUrl: z.string().optional(),
    message: z.string().optional(),
  }),
);

/**
 * HTTPS Git credentials the host wants available to `git` in the sandbox.
 * Opengeni stores them in a renewable file and points a credential helper at
 * it, so a refreshed token applies to the next git command.
 */
const ProviderGitCredential = /* @__PURE__ */ defineSchema(() =>
  z.object({
    host: primitives.string
      .trim()
      .min(1)
      .max(253)
      .regex(/^[A-Za-z0-9.-]+(:\d{1,5})?$/, "host must be a bare hostname"),
    username: z.string().min(1).max(256).optional(),
    password: z.string().min(1).max(16384),
  }),
);

const FORBIDDEN_MCP_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "mcp-session-id",
  "mcp-protocol-version",
  "content-type",
  "accept",
]);

/** Exact WHATWG normalization; IDs, URL credentials and fragments are never targets. */
export function normalizeCredentialProviderMcpUrl(value: string): string {
  const url = new URL(value);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error("MCP credential URL must be an HTTP endpoint without credentials or fragment");
  }
  return url.href;
}

const ProviderMcpUrl = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(8)
    .max(2048)
    .refine((value) => {
      try {
        normalizeCredentialProviderMcpUrl(value);
        return true;
      } catch {
        return false;
      }
    }, "MCP credential url must be an HTTP endpoint without credentials or fragment")
    .transform(normalizeCredentialProviderMcpUrl),
);

/** Secret, turn-local headers for one session-attached remote MCP, by normalized URL only. */
export const CredentialProviderMcpHeaders = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      url: ProviderMcpUrl,
      headers: secretValue(z.record(primitives.string, primitives.string)),
      expiresAt: z.iso.datetime({ offset: true }).optional(),
    })
    .strict()
    .superRefine((entry, context) => {
      const headers = Object.entries(entry.headers);
      const seen = new Set<string>();
      let bytes = 0;
      if (headers.length === 0 || headers.length > 32) {
        context.addIssue({ code: "custom", message: "MCP headers must contain 1–32 entries" });
      }
      for (const [name, value] of headers) {
        const lower = name.toLowerCase();
        if (
          name.length > 128 ||
          name.length === 0 ||
          /[^!#$%&'*+.^_`|~0-9A-Za-z-]/.test(name) ||
          FORBIDDEN_MCP_HEADERS.has(lower) ||
          seen.has(lower)
        ) {
          context.addIssue({ code: "custom", message: "Invalid or duplicate MCP header name" });
        }
        seen.add(lower);
        const valueBytes = new TextEncoder().encode(value).byteLength;
        bytes += name.length + valueBytes;
        if (valueBytes > 16384 || /[^\t\u0020-\u007e\u0080-\u00ff]/.test(value)) {
          context.addIssue({ code: "custom", message: "Invalid or oversized MCP header value" });
        }
      }
      if (bytes > 65536) {
        context.addIssue({ code: "custom", message: "MCP header material exceeds 64 KiB" });
      }
    }),
);
export type CredentialProviderMcpHeaders = z.infer<typeof CredentialProviderMcpHeaders>;

export const CredentialProviderMcpMaterial = /* @__PURE__ */ defineSchema(() =>
  z
    .array(CredentialProviderMcpHeaders)
    .max(32)
    .superRefine((entries, context) => {
      if (new Set(entries.map((entry) => entry.url)).size !== entries.length) {
        context.addIssue({ code: "custom", message: "Duplicate MCP server target" });
      }
    }),
);
export type CredentialProviderMcpMaterial = z.infer<typeof CredentialProviderMcpMaterial>;

/** What a credential provider returns. Scope echoes are added by Opengeni. */
export const CredentialProviderResponse = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ok"),
      environment: z.record(primitives.string, primitives.string).optional(),
      files: z
        .array(
          z.object({
            path: primitives.string,
            content: primitives.string,
            mode: z.enum(["0400", "0600"]).optional(),
          }),
        )
        .optional(),
      fileEnvironment: z.record(primitives.string, primitives.string).optional(),
      git: z.array(ProviderGitCredential).max(16).optional(),
      mcp: CredentialProviderMcpMaterial.optional(),
      expiresAt: z.string().nullable().optional(),
      authNeeded: z.array(ProviderAuthNeeded).optional(),
    }),
    z.object({ status: z.literal("not_applicable") }),
    z.object({ status: z.literal("auth_needed"), authNeeded: z.array(ProviderAuthNeeded).min(1) }),
  ]),
);
export type CredentialProviderResponse = z.infer<typeof CredentialProviderResponse>;

/** Immediate signing-secret rotation; the new secret is returned once. */
export const RotateWorkspaceCredentialProviderSecretResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ provider: WorkspaceCredentialProvider, secret: primitives.string }).strict(),
);
export type RotateWorkspaceCredentialProviderSecretResponse = z.infer<
  typeof RotateWorkspaceCredentialProviderSecretResponse
>;
export const RotateOrganizationCredentialProviderSecretResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ provider: OrganizationCredentialProvider, secret: primitives.string }).strict(),
);
export type RotateOrganizationCredentialProviderSecretResponse = z.infer<
  typeof RotateOrganizationCredentialProviderSecretResponse
>;
export const RotateWorkspaceWebhookSecretResponse = CreateWorkspaceWebhookResponse;
export type RotateWorkspaceWebhookSecretResponse = z.infer<
  typeof RotateWorkspaceWebhookSecretResponse
>;
export const RotateOrganizationWebhookSecretResponse = CreateOrganizationWebhookResponse;
export type RotateOrganizationWebhookSecretResponse = z.infer<
  typeof RotateOrganizationWebhookSecretResponse
>;

/**
 * The outcome of one test request to a webhook or credential-provider
 * endpoint. Nothing is stored: the request is sent once, synchronously.
 * Credential values never appear; `credentials` names what a run would get.
 */
export const IntegrationEndpointTestResult = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** A 2xx answer (for a provider, also a valid response body). */
      ok: primitives.boolean,
      /** The HTTP status, or null when the endpoint was not reached. */
      status: z.number().int().nullable(),
      durationMs: primitives.nonnegativeInteger,
      /** What went wrong, in one sentence, or null. */
      error: primitives.nullableString,
      /** The exact JSON body Opengeni signed and sent. */
      request: primitives.string,
      /** The start of the endpoint's answer. Omitted for a successful provider answer. */
      responseBody: primitives.nullableString,
      credentials: z
        .object({
          status: z.enum(["ok", "not_applicable", "auth_needed"]),
          environment: z.array(primitives.string),
          files: z.array(primitives.string),
          git: z.array(primitives.string),
          mcp: z.array(primitives.string),
          expiresAt: primitives.nullableString,
          authNeeded: z.array(
            z.object({
              reason: primitives.string,
              providerDomain: primitives.nullableString,
              message: primitives.nullableString,
            }),
          ),
        })
        .strict()
        .nullable(),
    })
    .strict(),
);
export type IntegrationEndpointTestResult = z.infer<typeof IntegrationEndpointTestResult>;

export const TestWorkspaceWebhookResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ result: IntegrationEndpointTestResult }).strict(),
);
export type TestWorkspaceWebhookResponse = z.infer<typeof TestWorkspaceWebhookResponse>;

/** Tests the provider runs in this workspace would use: its own, else the organization's. */
export const TestWorkspaceCredentialProviderResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      lane: z.enum(["workspace", "organization"]),
      url: primitives.string,
      result: IntegrationEndpointTestResult,
    })
    .strict(),
);
export type TestWorkspaceCredentialProviderResponse = z.infer<
  typeof TestWorkspaceCredentialProviderResponse
>;

/**
 * Organization registrations that apply to one workspace, for workspace
 * administrators: an enabled organization provider whose filter matches
 * (even when this workspace overrides it) and the enabled organization
 * webhooks that also receive this workspace's events. Never secrets.
 */
export const WorkspaceInheritedIntegrationsResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      credentialProvider: z
        .object({
          url: primitives.string,
          timeoutMs: z.number().int(),
          updatedAt: primitives.string,
        })
        .strict()
        .nullable(),
      webhooks: z.array(
        z
          .object({
            id: primitives.uuid,
            url: primitives.string,
            eventTypes: z.array(WorkspaceWebhookEventType),
            description: primitives.nullableString,
          })
          .strict(),
      ),
    })
    .strict(),
);
export type WorkspaceInheritedIntegrationsResponse = z.infer<
  typeof WorkspaceInheritedIntegrationsResponse
>;
