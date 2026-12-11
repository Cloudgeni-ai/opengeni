import { z } from "zod";
import { defineSchema } from "./define-schema";

/** An organization's Microsoft Entra ID single sign-on (docs/entra-sso.md). */
export const EntraSsoConnection = /* @__PURE__ */ defineSchema(() =>
  z.object({
    tenantId: z.string(),
    tenantName: z.string().nullable(),
    /** Domains Entra lists as verified for the tenant. */
    verifiedDomains: z.array(z.string()),
    /** The verified domains this organization's SSO covers. */
    domains: z.array(z.string()),
    enabled: z.boolean(),
    requireSso: z.boolean(),
    /** The owner who keeps password and passkey sign-in while Require SSO is on. */
    emergencyOwner: z.string().nullable(),
    connectedBy: z.string().nullable(),
    connectedAt: z.string(),
    userCount: z.number().int().nonnegative(),
    revision: z.number().int().positive(),
  }),
);
export type EntraSsoConnection = z.infer<typeof EntraSsoConnection>;

export const GetEntraSsoResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** False when this deployment has no Microsoft sign-in app. */
    available: z.boolean(),
    connection: EntraSsoConnection.nullable(),
  }),
);
export type GetEntraSsoResponse = z.infer<typeof GetEntraSsoResponse>;

export const StartEntraSsoConnectRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    /** Where in the app to come back to; an app path such as /workspaces/…. */
    returnPath: z.string().max(2048).optional(),
  }),
);
export const StartEntraSsoConnectResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ url: z.string().url() }),
);

export const UpdateEntraSsoRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    expectedRevision: z.number().int().positive(),
    domains: z.array(z.string().trim().min(3).max(253)).max(500).optional(),
    enabled: z.boolean().optional(),
    requireSso: z.boolean().optional(),
  }),
);
export type UpdateEntraSsoRequest = z.infer<typeof UpdateEntraSsoRequest>;

export const UpdateEntraSsoResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    connection: EntraSsoConnection,
    /** Sessions ended because Require SSO now covers them. */
    endedSessions: z.number().int().nonnegative(),
  }),
);
export type UpdateEntraSsoResponse = z.infer<typeof UpdateEntraSsoResponse>;

/** `?sso=` on the page the admin returns to after connecting. */
export const ENTRA_SSO_RETURN_PARAMETER = "entra_sso";
