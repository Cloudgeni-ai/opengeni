export function compactBase64Env(value: string | undefined): string | undefined {
  return value?.replace(/\s/g, "");
}

export interface RuntimeEnvEntry {
  key: string;
  value: string | undefined;
  required: boolean;
  fromSensitiveTerraformOutput?: string;
}

export function inferredOpenAiProvider(
  env: Record<string, string | undefined>,
): "openai" | "azure" {
  if (env.OPENGENI_OPENAI_PROVIDER === "openai" || env.OPENGENI_OPENAI_PROVIDER === "azure") {
    return env.OPENGENI_OPENAI_PROVIDER;
  }
  if (
    env.OPENGENI_AZURE_OPENAI_API_KEY ||
    env.OPENGENI_AZURE_OPENAI_BASE_URL ||
    env.OPENGENI_AZURE_OPENAI_ENDPOINT
  ) {
    return "azure";
  }
  return "openai";
}

export function defaultAstraModel(env: Record<string, string | undefined>): string {
  return inferredOpenAiProvider(env) === "azure" ? "gpt-6.2-astra" : "gpt-6.3-astra";
}

export function defaultOpenAiAllowedModels(env: Record<string, string | undefined>): string {
  const previous = "gpt-6.2-astra,gpt-6.2-sol,gpt-6-sol,gpt-6-luna";
  return inferredOpenAiProvider(env) === "azure" ? previous : `gpt-6.3-astra,${previous}`;
}

export function azureOpenAIApiVersionRequired(env: Record<string, string | undefined>): boolean {
  const baseUrl = env.OPENGENI_AZURE_OPENAI_BASE_URL?.replace(/\/+$/, "").toLowerCase();
  return !baseUrl || !baseUrl.endsWith("/openai/v1");
}

export function requiredEnv(key: string, value: string | undefined): RuntimeEnvEntry {
  return { key, value: nonEmpty(value), required: true };
}

/** Everything about the SMTP relay except its required host. */
export const MANAGED_EMAIL_SMTP_OPTIONAL_ENV = [
  "OPENGENI_SMTP_PORT",
  "OPENGENI_SMTP_TLS_MODE",
  "OPENGENI_SMTP_ALLOW_PLAINTEXT",
  "OPENGENI_SMTP_TLS_VERIFY",
  "OPENGENI_SMTP_TLS_CA_CERTIFICATE_BASE64",
  "OPENGENI_SMTP_USERNAME",
  "OPENGENI_SMTP_PASSWORD",
  "OPENGENI_SMTP_CONNECT_TIMEOUT_MS",
  "OPENGENI_SMTP_SOCKET_TIMEOUT_MS",
  "OPENGENI_SMTP_SEND_TIMEOUT_MS",
] as const;

export const MANAGED_AUTH_APPLE_ENV = [
  "OPENGENI_MANAGED_AUTH_APPLE_CLIENT_ID",
  "OPENGENI_MANAGED_AUTH_APPLE_TEAM_ID",
  "OPENGENI_MANAGED_AUTH_APPLE_KEY_ID",
  "OPENGENI_MANAGED_AUTH_APPLE_PRIVATE_KEY",
  "OPENGENI_MANAGED_AUTH_APPLE_APP_BUNDLE_IDENTIFIER",
] as const;

export const MANAGED_AUTH_MICROSOFT_ENV = [
  "OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_ID",
  "OPENGENI_MANAGED_AUTH_MICROSOFT_PRIVATE_KEY",
  "OPENGENI_MANAGED_AUTH_MICROSOFT_CERTIFICATE_THUMBPRINT",
  "OPENGENI_MANAGED_AUTH_MICROSOFT_CLIENT_SECRET",
] as const;

export function valueEnv(key: string, value: string | undefined): RuntimeEnvEntry {
  return { key, value: nonEmpty(value), required: false };
}

export function envOrRequiredRuntime(
  key: string,
  value: string | undefined,
  required: boolean,
): RuntimeEnvEntry {
  return required ? requiredEnv(key, value) : valueEnv(key, value);
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const resolved = nonEmpty(value);
    if (resolved) {
      return resolved;
    }
  }
  return undefined;
}

export function dedupeRuntimeEnv(entries: RuntimeEnvEntry[]): RuntimeEnvEntry[] {
  const byKey = new Map<string, RuntimeEnvEntry>();
  for (const entry of entries) {
    const existing = byKey.get(entry.key);
    if (!existing) {
      byKey.set(entry.key, entry);
      continue;
    }
    byKey.set(entry.key, {
      ...existing,
      value: existing.value || entry.value,
      required: existing.required || entry.required,
      ...(existing.fromSensitiveTerraformOutput || entry.fromSensitiveTerraformOutput
        ? {
            fromSensitiveTerraformOutput:
              existing.fromSensitiveTerraformOutput ?? entry.fromSensitiveTerraformOutput,
          }
        : {}),
    });
  }
  return [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
}
