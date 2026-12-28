import { z } from "zod";
import { defineSchema } from "../define-schema";

export const AccountRole = /* @__PURE__ */ defineSchema(() => z.enum(["owner", "admin", "member"]));

export type AccountRole = z.infer<typeof AccountRole>;

/**
 * Settled tenancy vocabulary for resources that may outlive or be used from
 * more than one workspace. This names authority only; parsing one of these
 * contracts never authorizes access by itself.
 */
export const ResourceAuthorityScope = /* @__PURE__ */ defineSchema(() =>
  z.enum(["organization", "workspace", "user"]),
);

export type ResourceAuthorityScope = z.infer<typeof ResourceAuthorityScope>;

export const ResourceAuthorityListScope = /* @__PURE__ */ defineSchema(() =>
  z.enum(["effective", "organization", "workspace", "user"]),
);

export type ResourceAuthorityListScope = z.infer<typeof ResourceAuthorityListScope>;

export const OrganizationMembershipStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["provisioning", "active", "suspended", "revoked"]),
);

export type OrganizationMembershipStatus = z.infer<typeof OrganizationMembershipStatus>;
