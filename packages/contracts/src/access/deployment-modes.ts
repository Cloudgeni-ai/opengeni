import { z } from "zod";
import { defineSchema } from "../define-schema";

export const ProductAccessMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["local", "configured", "managed"]),
);

export type ProductAccessMode = z.infer<typeof ProductAccessMode>;

export const BillingMode = /* @__PURE__ */ defineSchema(() => z.enum(["disabled", "stripe"]));

export type BillingMode = z.infer<typeof BillingMode>;

export const EntitlementsMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["none", "static", "managed"]),
);

export type EntitlementsMode = z.infer<typeof EntitlementsMode>;

export const UsageLimitsMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["none", "static", "managed"]),
);

export type UsageLimitsMode = z.infer<typeof UsageLimitsMode>;
