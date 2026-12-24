import { z } from "zod";
import * as primitives from "../primitives";
import { UserResourceDelegation } from "../access/user-resources";
import { defineSchema } from "../define-schema";
import { GitRepositoryAccess } from "./git-credentials";

export const McpConnectionResourceScope = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Provider-stable repository identity, serialized as a string on the wire. */
      id: z.string().min(1).max(512),
      kind: z.literal("repository"),
    })
    .strict(),
);

export type McpConnectionResourceScope = z.infer<typeof McpConnectionResourceScope>;

export const McpConnectionResourceScopes = /* @__PURE__ */ defineSchema(() =>
  z
    .array(McpConnectionResourceScope)
    .min(1)
    .max(256)
    .superRefine((resources, context) => {
      const seen = new Set<string>();
      for (const [index, resource] of resources.entries()) {
        const key = `${resource.kind}\0${resource.id}`;
        if (seen.has(key)) {
          context.addIssue({
            code: "custom",
            message: "selectedResources must not contain duplicates",
            path: [index],
          });
        }
        seen.add(key);
      }
    }),
);

export const McpServerConnectionRef = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Opaque host or standalone connection identifier. */
      connectionId: z.string().min(1).optional(),
      /** Explicit native catalog selector. Never overrides an exact connection pin. */
      accountSelection: z.literal("all_eligible").optional(),
      /** Host-owned credential authority; omission keeps Opengeni's native connection authority. */
      authoritySource: z.literal("host").optional(),
      /** Durable fixed reference, or an explicit configuration-only selector.
       * accepted_turn resolves only from immutable accepted-work authority. */
      hostBinding: z
        .union([
          z
            .object({
              bindingId: primitives.uuid,
              generation: primitives.positiveInteger.safe(),
            })
            .strict(),
          z.object({ selection: z.literal("accepted_turn") }).strict(),
        ])
        .optional(),
      /** Stable provider family (for example github, gitlab, or azure_devops). */
      provider: z.string().min(1).max(128).optional(),
      /** Provider host or tenant domain. */
      providerDomain: primitives.nonEmptyString,
      kind: z.enum(["oauth2", "api_key", "app_install", "delegated"]).optional(),
      scopes: z.array(primitives.nonEmptyString).optional(),
      /** OAuth resource indicator. This is distinct from selectedResources. */
      resource: z.string().min(1).optional(),
      /** Exact provider resources this MCP binding is allowed to operate on. */
      selectedResources: McpConnectionResourceScopes.optional(),
      subjectScope: z.enum(["workspace", "subject"]).optional(),
    })
    .strict()
    .superRefine((reference, context) => {
      if (
        reference.accountSelection &&
        (reference.connectionId !== undefined ||
          reference.authoritySource === "host" ||
          reference.selectedResources !== undefined)
      ) {
        context.addIssue({
          code: "custom",
          path: ["accountSelection"],
          message:
            "An all-eligible selector cannot contain an exact connection, host authority, or selected resources",
        });
      }
      const acceptedTurn = reference.hostBinding && "selection" in reference.hostBinding;
      if (
        acceptedTurn &&
        (reference.connectionId !== undefined || reference.subjectScope !== "subject")
      ) {
        context.addIssue({
          code: "custom",
          path: ["hostBinding"],
          message:
            "Accepted-turn selection requires subject scope and forbids a configured connectionId",
        });
      }
      if (reference.authoritySource === "host" && !reference.connectionId && !acceptedTurn) {
        context.addIssue({
          code: "custom",
          message: "host authority requires connectionId",
          path: ["connectionId"],
        });
      }
      if (reference.hostBinding && reference.authoritySource !== "host")
        context.addIssue({
          code: "custom",
          path: ["hostBinding"],
          message: "Durable binding requires host authority",
        });
      if (!reference.selectedResources) return;
      if (!reference.connectionId && !acceptedTurn) {
        context.addIssue({
          code: "custom",
          message: "selectedResources requires connectionId",
          path: ["connectionId"],
        });
      }
      if (!reference.provider) {
        context.addIssue({
          code: "custom",
          message: "selectedResources requires provider",
          path: ["provider"],
        });
      }
    }),
);

export type McpServerConnectionRef = z.infer<typeof McpServerConnectionRef>;

/** Internal frozen authority for one personal MCP connection. */
export const McpPersonalConnectionDelegation = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      serverId: z.string().min(1).max(256),
      /** Canonical policy/catalog identity when serverId is an account route. */
      canonicalServerId: z.string().min(1).max(256).optional(),
      connectionId: primitives.uuid,
      /**
       * Immutable physical workspace that owns an activated common-user
       * connection. It is server-resolved from the selected authority and lets
       * provider adapters load only that exact row when the accepted turn runs
       * in another workspace of the same organization.
       */
      originWorkspaceId: primitives.optionalUuid,
      ownerSubjectId: z.string().min(1).max(512),
      providerDomain: z.string().min(1).max(2048),
      kind: z.enum(["oauth2", "api_key", "app_install", "delegated"]).optional(),
      connectionType: z.enum(["mcp", "social", "atlassian", "github_personal"]).optional(),
      /**
       * Historical receipt data only. This schema also reads persisted work from
       * before the sender-owned cutover. Current admission rejects this field;
       * provider execution requires the canonical sender snapshot, never this grant.
       */
      userDelegation: UserResourceDelegation.optional(),
      /**
       * Personal GitHub only: the exact repository authority frozen when this
       * accepted work was admitted. The credential binding is evidence, not an
       * authorization; physical provider use must revalidate every mutable
       * connection/grant/selection fence against this snapshot.
       */
      personalGitHubRepositorySelection: z
        .object({
          credentialBindingId: primitives.uuid,
          connectionAuthorityGeneration: primitives.positiveInteger,
          selectionGeneration: primitives.positiveInteger,
          /**
           * "All my repositories" was on when this work was accepted: any
           * repository the person can access on GitHub, up to this access,
           * rechecked live (mode and GitHub permission) on every use. The
           * listed repositories are the ones attached to the work.
           */
          allRepositoriesAccess: GitRepositoryAccess.optional(),
          repositories: z
            .array(
              z
                .object({
                  repositoryId: primitives.string.regex(/^[1-9]\d*$/u),
                  fullName: z.string().min(3).max(140),
                  canonicalUrl: z.string().url().max(512),
                  ref: z.string().min(1).max(255),
                  access: GitRepositoryAccess,
                  selectionGeneration: primitives.positiveInteger,
                })
                .strict(),
            )
            .max(100),
        })
        .strict()
        .optional(),
      /**
       * Google Drive publication only: the exact output destination frozen when
       * this delegation was accepted, so a later connection-settings change can
       * never redirect an already-accepted turn's publication. Structurally
       * mirrors GoogleDriveOutputDestination (defined in ./google-drive, which
       * imports this module - hence the inline shape). Absent on pre-freeze
       * turns, which keep the bounded legacy live-resolution behavior.
       */
      outputDestination: z
        .object({
          folderId: z.string().min(1).max(256),
          folderName: z.string().min(1).max(1024),
          driveId: z.string().min(1).max(256).nullable(),
          location: z.enum(["my_drive", "shared_drive"]),
          selectedAt: primitives.string.datetime({ offset: true }),
        })
        .strict()
        .optional(),
    })
    .strict()
    .superRefine((delegation, context) => {
      const personalGitHub = delegation.connectionType === "github_personal";
      if (personalGitHub !== (delegation.personalGitHubRepositorySelection !== undefined)) {
        context.addIssue({
          code: "custom",
          path: ["personalGitHubRepositorySelection"],
          message: "personal GitHub delegation requires one repository authority snapshot",
        });
      }
      if (!personalGitHub) return;
      if (
        delegation.serverId !== "github:personal" ||
        delegation.providerDomain !== "github.com" ||
        delegation.kind !== "oauth2" ||
        !delegation.originWorkspaceId
      ) {
        context.addIssue({
          code: "custom",
          message: "personal GitHub delegation requires exact user-owned connection authority",
        });
      }
      const repositories = delegation.personalGitHubRepositorySelection?.repositories ?? [];
      if (
        repositories.length === 0 &&
        delegation.personalGitHubRepositorySelection?.allRepositoriesAccess === undefined
      ) {
        context.addIssue({
          code: "custom",
          path: ["personalGitHubRepositorySelection", "repositories"],
          message: "personal GitHub delegation requires a repository or All my repositories",
        });
      }
      const repositoryIds = new Set<string>();
      const canonicalUrls = new Set<string>();
      repositories.forEach((repository, index) => {
        const canonicalUrl = repository.canonicalUrl.toLowerCase();
        if (
          !/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/u.test(
            repository.fullName,
          ) ||
          repository.canonicalUrl !== `https://github.com/${repository.fullName}`
        ) {
          context.addIssue({
            code: "custom",
            path: ["personalGitHubRepositorySelection", "repositories", index, "canonicalUrl"],
            message: "personal GitHub repository identity must be canonical",
          });
        }
        if (repositoryIds.has(repository.repositoryId)) {
          context.addIssue({
            code: "custom",
            path: ["personalGitHubRepositorySelection", "repositories", index, "repositoryId"],
            message: "personal GitHub repositories must be unique by provider id",
          });
        }
        if (canonicalUrls.has(canonicalUrl)) {
          context.addIssue({
            code: "custom",
            path: ["personalGitHubRepositorySelection", "repositories", index, "canonicalUrl"],
            message: "personal GitHub repositories must be unique by canonical URL",
          });
        }
        repositoryIds.add(repository.repositoryId);
        canonicalUrls.add(canonicalUrl);
      });
    }),
);

export type McpPersonalConnectionDelegation = z.infer<typeof McpPersonalConnectionDelegation>;

/**
 * Exact personal MCP authority frozen on one causal turn or scheduled task.
 * One server can have at most one account; bounded validation keeps corrupt JSON
 * from becoming executable credential authority at a DB read boundary.
 */
export const McpPersonalConnectionDelegations = /* @__PURE__ */ defineSchema(() =>
  z
    .array(McpPersonalConnectionDelegation)
    .max(128)
    .superRefine((delegations, context) => {
      const seen = new Set<string>();
      for (const [index, delegation] of delegations.entries()) {
        if (seen.has(delegation.serverId)) {
          context.addIssue({
            code: "custom",
            message: "personal MCP delegations must be unique by serverId",
            path: [index, "serverId"],
          });
        }
        seen.add(delegation.serverId);
      }
    }),
);

export const McpPersonalConnectionSummary = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      serverId: z.string().min(1).max(256),
      providerDomain: z.string().min(1).max(2048),
    })
    .strict(),
);

export type McpPersonalConnectionSummary = z.infer<typeof McpPersonalConnectionSummary>;

/** Internal, server-resolved account route frozen with accepted work. It is
 * not a public credential grant and must never be accepted from a caller. */
export const McpConnectionAccountBinding = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      serverId: z.string().min(1).max(256),
      canonicalServerId: z.string().min(1).max(256),
      connectionId: primitives.uuid,
      originWorkspaceId: primitives.uuid,
      subjectScope: z.enum(["workspace", "subject"]),
      ownerSubjectId: z.string().min(1).max(512).nullable(),
      accountLabel: z.string().min(1).max(512),
      providerDomain: z.string().min(1).max(2048),
      kind: z.enum(["oauth2", "api_key", "app_install", "delegated"]),
      connectionRef: McpServerConnectionRef,
      connectionAuthorityGeneration: z.number().int().positive().optional(),
    })
    .strict()
    .superRefine((binding, context) => {
      if (
        binding.connectionRef.authoritySource === "host" ||
        binding.connectionRef.connectionId !== binding.connectionId ||
        binding.connectionRef.subjectScope !== binding.subjectScope ||
        binding.connectionRef.providerDomain !== binding.providerDomain ||
        binding.connectionRef.kind !== binding.kind
      ) {
        context.addIssue({
          code: "custom",
          path: ["connectionRef"],
          message: "Account reference must match its frozen identity",
        });
      }
      if ((binding.subjectScope === "subject") !== (binding.ownerSubjectId !== null)) {
        context.addIssue({
          code: "custom",
          path: ["ownerSubjectId"],
          message: "Only personal account bindings retain an owner",
        });
      }
    }),
);

export type McpConnectionAccountBinding = z.infer<typeof McpConnectionAccountBinding>;

export const McpConnectionAccountBindings = /* @__PURE__ */ defineSchema(() =>
  z
    .array(McpConnectionAccountBinding)
    .max(128)
    .superRefine((bindings, context) => {
      const routes = new Set<string>();
      const accounts = new Set<string>();
      bindings.forEach((binding, index) => {
        const account = JSON.stringify([binding.canonicalServerId, binding.connectionId]);
        if (routes.has(binding.serverId) || accounts.has(account)) {
          context.addIssue({
            code: "custom",
            path: [index],
            message: "Account bindings require unique routes and connector-account pairs",
          });
        }
        routes.add(binding.serverId);
        accounts.add(account);
      });
    }),
);

/**
 * Account choice only. The authenticated sender supplies authority; selecting
 * an account never delegates it to another participant or conversation.
 */
export const McpConnectionAccountSelection = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      serverId: z.string().min(1).max(256),
      connectionId: primitives.uuid,
    })
    .strict(),
);

export type McpConnectionAccountSelection = z.infer<typeof McpConnectionAccountSelection>;

export const McpConnectionAccountSelections = /* @__PURE__ */ defineSchema(() =>
  z
    .array(McpConnectionAccountSelection)
    .max(128)
    .superRefine((selections, context) => {
      const seen = new Set<string>();
      const specialized = new Set<string>();
      for (const [index, selection] of selections.entries()) {
        if (
          selection.serverId === "github:personal" ||
          selection.serverId === "google-drive-publishing"
        ) {
          if (specialized.has(selection.serverId)) {
            context.addIssue({
              code: "custom",
              message: "This specialized surface accepts only one connection account",
              path: [index, "serverId"],
            });
          }
          specialized.add(selection.serverId);
        }
        const key = JSON.stringify([selection.serverId, selection.connectionId]);
        if (seen.has(key)) {
          context.addIssue({
            code: "custom",
            message: "connection account selections must be unique by serverId and connectionId",
            path: [index, "serverId"],
          });
        }
        seen.add(key);
      }
    }),
);

/**
 * What a person decided about connector accounts for a turn, as opposed to the
 * accounts that turn was bound to. Autonomous work that continues the turn
 * (goal continuations, wait wake-ups, command results, child results) carries
 * this intent and resolves it again for the same person at each turn, so it
 * uses that person's current accounts instead of a copy of earlier ones.
 *
 * `principal` is whose personal accounts may be used: the person whose
 * authenticated request accepted the turn, or `none` when that request could
 * not use personal accounts (service work, delegated bearers). `selections`
 * are the accounts the person explicitly picked; every other connector uses
 * the principal's default accounts.
 */
export const ConnectionAccountIntent = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      version: z.literal(1),
      principal: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("subject"), subjectId: z.string().min(1).max(512) }).strict(),
        z.object({ kind: z.literal("none") }).strict(),
      ]),
      selections: McpConnectionAccountSelections,
    })
    .strict(),
);

export type ConnectionAccountIntent = z.infer<typeof ConnectionAccountIntent>;
