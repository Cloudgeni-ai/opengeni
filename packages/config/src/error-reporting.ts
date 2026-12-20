import { z } from "zod";

/**
 * Optional server error reporting to a Sentry-compatible DSN (Sentry,
 * self-hosted Sentry, GlitchTip). Its own module so processes that never load
 * the full settings (the web server, the artifact sidecars) validate it with
 * the same schema `getSettings` uses. Off unless OPENGENI_SENTRY_DSN is set.
 */

const DSN_ERROR =
  "OPENGENI_SENTRY_DSN must be a Sentry-compatible DSN: http(s)://<public key>@<host>/<project id>";

function isSentryDsn(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const projectId = url.pathname.split("/").filter(Boolean).at(-1);
  return (
    (url.protocol === "https:" || url.protocol === "http:") &&
    url.username.length > 0 &&
    url.hostname.length > 0 &&
    projectId !== undefined &&
    url.search === "" &&
    url.hash === ""
  );
}

// The messages never echo the value: a DSN carries the project's ingest key.
export const ErrorReportingSettingsShape = {
  sentryDsn: z.string().trim().refine(isSentryDsn, { message: DSN_ERROR }).optional(),
  sentryEnvironment: z
    .string()
    .trim()
    .min(1)
    .max(64, "OPENGENI_SENTRY_ENVIRONMENT must be at most 64 characters")
    .regex(/^[^\s/]+$/, "OPENGENI_SENTRY_ENVIRONMENT must not contain whitespace or slashes")
    .optional(),
};

const ErrorReportingSettingsSchema = z.object({
  environment: z.string().default("local"),
  deploymentRevision: z.string().default("dev"),
  serverVersion: z.string().optional(),
  ...ErrorReportingSettingsShape,
});

export type ErrorReportingSettings = z.infer<typeof ErrorReportingSettingsSchema>;

function optional(name: string, source: NodeJS.ProcessEnv): string | undefined {
  const value = source[name];
  return value && value.trim().length > 0 ? value : undefined;
}

/** The error-reporting environment names, as `getSettings` reads them. */
export function errorReportingEnvironment(source: NodeJS.ProcessEnv) {
  return {
    sentryDsn: optional("OPENGENI_SENTRY_DSN", source),
    sentryEnvironment: optional("OPENGENI_SENTRY_ENVIRONMENT", source),
  };
}

export function getErrorReportingSettings(
  source: NodeJS.ProcessEnv = process.env,
): ErrorReportingSettings {
  return ErrorReportingSettingsSchema.parse({
    environment: optional("OPENGENI_ENVIRONMENT", source),
    deploymentRevision:
      optional("OPENGENI_DEPLOYMENT_REVISION", source) ??
      optional("SOURCE_VERSION", source) ??
      optional("GITHUB_SHA", source),
    serverVersion: optional("OPENGENI_SERVER_VERSION", source),
    ...errorReportingEnvironment(source),
  });
}
