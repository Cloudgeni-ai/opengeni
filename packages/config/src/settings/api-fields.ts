import { z } from "zod";
import { EnvBoolean } from "./env-values";

export const apiFields = {
  authRequired: EnvBoolean.default(false),
  accessKey: z.string().optional(),
  authAllowHealth: EnvBoolean.default(true),
  authAllowMetrics: EnvBoolean.default(false),
  apiHost: z.string().default("0.0.0.0"),
  apiPort: z.coerce.number().int().positive().default(8000),
  // When set, GET /metrics is served only on this dedicated internal listener
  // and never on the public API port that an ingress forwards to.
  apiMetricsPort: z.coerce.number().int().positive().optional(),
  // Time the API process has between SIGTERM and being killed: the pod's
  // termination grace minus its preStop drain (the Helm chart renders it).
  // In-flight requests drain for this less a ten-second exit margin, then the
  // process closes its clients and exits within it.
  apiShutdownGraceMs: z.coerce.number().int().min(0).max(3_600_000).default(30_000),
  workerHttpPort: z.coerce.number().int().positive().default(8001),
  // Worker-side first-party MCP traffic stays on the deployment's internal
  // network. OPENGENI_MCP_URL remains the sandbox/external route used by
  // Codemode and remote placements.
  opengeniMcpInternalUrl: z.string().url().optional(),
  opengeniMcpUrl: z.string().url().optional(),
  // Origins allowed to send browser cookies cross-origin. Other origins may
  // call the public API with bearer credentials, but never receive credentialed
  // CORS responses.
  corsAllowOriginRegex: z.string().default(String.raw`^https?://(localhost|127\.0\.0\.1)(:\d+)?$`),
  // Exact product origins allowed for authenticated server-side interaction attachments.
  interactionViewerOrigins: z.string().optional(),
  // `local` access mode only: extra exact browser origins, comma-separated,
  // that may call the unauthenticated API besides this stack's own web and
  // public origins. Local access mode ignores `corsAllowOriginRegex`.
  localAllowedOrigins: z.string().optional(),
  // Exact marketing-site origins, comma-separated, that may read the signed-in
  // visitor's display name and avatar from `GET /v1/auth/display-identity` with
  // cookies. Grants credentialed CORS on that one read-only path only; empty
  // (the default) disables it. Never widens `corsAllowOriginRegex`.
  landingOrigins: z.string().optional(),
};
