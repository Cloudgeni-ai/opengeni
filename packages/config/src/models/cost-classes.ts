import { z } from "zod";

export const ModelCostClass = z.enum(["free", "credits"]);

export type ModelCostClass = z.infer<typeof ModelCostClass>;

export const ConfiguredModelCostClass = z.enum([
  "free",
  "credits",
  "subscription",
  "workspace",
  "organization",
]);

export type ConfiguredModelCostClass = z.infer<typeof ConfiguredModelCostClass>;

export const ModelNote = z
  .string()
  .max(500)
  .refine((value) => !/[\r\n|]/u.test(value), {
    message: "model notes must not contain newlines or the | field separator",
  });
