// Integration instance keys. Lives outside the root module so light entry points such as
// `./connect` do not evaluate every contract schema. The root re-exports it.
import { z } from "zod";
import { defineSchema } from "./define-schema";

export const IntegrationInstanceKey = /* @__PURE__ */ defineSchema(() =>
  z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z0-9](?:[a-z0-9._/-]*[a-z0-9])?$/),
);
export type IntegrationInstanceKey = z.infer<typeof IntegrationInstanceKey>;
