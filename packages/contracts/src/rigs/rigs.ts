import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { SandboxBackend } from "../sandbox/backends";

// --- Rigs ---------------------------------------------------------------------
// Workspace-scoped, versioned sandbox machine definitions. A rig is the named
// truth; each sandbox is a disposable fork of a rig version. Versions are
// append-only and content-immutable; exactly one is active per rig.

// A self-declared health check: a name + the shell command that must exit 0.
export const RigCheck = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: z.string().min(1).max(120),
    command: z.string().min(1).max(8192),
  }),
);

export type RigCheck = z.infer<typeof RigCheck>;

export const RigProviderImageBuildStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["building", "ready", "failed", "unsupported"]),
);

export type RigProviderImageBuildStatus = z.infer<typeof RigProviderImageBuildStatus>;

export const RigProviderImage = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      backend: SandboxBackend,
      provider: z.string().min(1).max(64),
      status: RigProviderImageBuildStatus,
      // Exact immutable rig-definition/setup identity used to reject stale image
      // reuse when a version or its effective base image changes.
      contentHash: primitives.string.regex(/^sha256:[0-9a-f]{64}$/u),
      setupHash: primitives.string.regex(/^sha256:[0-9a-f]{64}$/u),
      sourceImage: z.string().max(2048).nullable(),
      buildRequestId: primitives.uuid,
      imageId: z.string().min(1).max(512).nullable(),
      imageDigest: z.string().min(1).max(512).nullable(),
      artifactId: primitives.nullableUuid,
      providerBindingKeyHash: primitives.string.regex(/^sha256:[0-9a-f]{64}$/u).nullable(),
      // Added after provider-image v1 shipped. Absence is retained for rolling
      // compatibility but means runtime must use logical-image + setup fallback
      // until an explicit verification cold-boots this exact image.
      coldBootValidation: z
        .object({
          version: z.literal(1),
          checkedAt: primitives.dateTime,
        })
        .optional(),
      provenance: z.object({
        kind: z.literal("rig_verification"),
        targetKind: z.enum(["change", "version"]),
        targetId: primitives.uuid,
      }),
      startedAt: primitives.dateTime,
      finishedAt: z.string().datetime().nullable(),
      error: z
        .object({
          code: z.string().min(1).max(120),
          message: z.string().min(1).max(2000),
          retryable: primitives.boolean,
        })
        .nullable(),
    })
    .superRefine((value, ctx) => {
      if (value.status === "ready" && !value.imageId && !value.imageDigest) {
        ctx.addIssue({
          code: "custom",
          path: ["imageId"],
          message: "ready provider images require an immutable image id or digest",
        });
      }
      if (
        value.status === "ready" &&
        value.backend === "modal" &&
        (value.artifactId === null || value.providerBindingKeyHash === null)
      ) {
        ctx.addIssue({
          code: "custom",
          path: [value.artifactId === null ? "artifactId" : "providerBindingKeyHash"],
          message: "ready Modal provider images require durable artifact ownership and binding",
        });
      }
      if (value.status !== "ready" && value.artifactId !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["artifactId"],
          message: "only ready provider images may retain a durable artifact",
        });
      }
      if (value.status === "building") {
        if (value.finishedAt !== null) {
          ctx.addIssue({
            code: "custom",
            path: ["finishedAt"],
            message: "building provider images cannot be finished",
          });
        }
        if (value.error !== null) {
          ctx.addIssue({
            code: "custom",
            path: ["error"],
            message: "building provider images cannot have a terminal error",
          });
        }
      } else if (value.finishedAt === null) {
        ctx.addIssue({
          code: "custom",
          path: ["finishedAt"],
          message: "terminal provider images require a finish timestamp",
        });
      }
      if ((value.status === "failed" || value.status === "unsupported") && value.error === null) {
        ctx.addIssue({
          code: "custom",
          path: ["error"],
          message: `${value.status} provider images require failure truth`,
        });
      }
      if (value.status === "ready" && value.error !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["error"],
          message: "ready provider images cannot retain an error",
        });
      }
      if (value.status !== "ready" && value.coldBootValidation !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["coldBootValidation"],
          message: "only ready provider images may retain cold-boot validation",
        });
      }
    }),
);

export type RigProviderImage = z.infer<typeof RigProviderImage>;

export const RigProviderImages = /* @__PURE__ */ defineSchema(() =>
  z.partialRecord(SandboxBackend, RigProviderImage),
);

export type RigProviderImages = z.infer<typeof RigProviderImages>;

export const RigVersion = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    rigId: primitives.uuid,
    version: primitives.positiveInteger,
    image: primitives.nullableString,
    setupScript: primitives.nullableString,
    checks: z.array(RigCheck),
    credentialHooks: z.array(primitives.string),
    changelog: primitives.nullableString,
    // Operational build metadata is version-bound but not part of the immutable
    // rig definition. Each backend records its own truthful build state.
    providerImages: RigProviderImages.default({}),
    // Attribution: the person's subject ('user:<id>'; older versions say
    // 'user:user:<id>') | 'session:<id>' | 'system'.
    createdBy: primitives.nullableString,
    active: primitives.boolean,
    createdAt: primitives.string,
  }),
);

export type RigVersion = z.infer<typeof RigVersion>;

export const RigVerificationHealth = /* @__PURE__ */ defineSchema(() =>
  z.object({
    checkHealth: z.enum(["passing", "failing", "unknown"]),
    lastVerifiedAt: primitives.nullableString,
  }),
);

export type RigVerificationHealth = z.infer<typeof RigVerificationHealth>;
