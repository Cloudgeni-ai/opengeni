import type { TerraformOutputs } from "./plan-types";

export function terraformOutputString(outputs: TerraformOutputs, name: string): string | undefined {
  const value = outputs[name]?.value;
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function terraformOutputObject(
  outputs: TerraformOutputs,
  name: string,
): Record<string, string> {
  const value = outputs[name]?.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string" && item.trim().length > 0) {
      out[key] = item;
    }
  }
  return out;
}
