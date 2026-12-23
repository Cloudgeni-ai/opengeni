/**
 * Default maximum provider silence on a generic OpenAI-compatible model stream
 * while the worker is waiting for the next chunk. Matches the Codex transport
 * and SuperGrok idle defaults (5 minutes): long enough for a reasoning model's
 * silent thinking gaps, short enough that a wedged stream recovers the same
 * turn instead of hanging until a worker roll.
 */
export const DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS = 300_000;

/**
 * Default maximum wait across keepalive-only traffic (SSE comments, `ping` /
 * `keepalive` events, repeated `response.in_progress`) for the next
 * model-progress event on a generic model stream. A provider can keep a
 * connection alive while its generation is wedged; this bounds that case.
 * Ten minutes leaves room for a reasoning model's longest silent thinking
 * window (reasoning summaries stream as progress).
 */
export const DEFAULT_MODEL_STREAM_PROGRESS_TIMEOUT_MS = 600_000;

/**
 * Managed email sender used when OPENGENI_EMAIL_FROM is unset. Its domain is
 * verified only on the hosted Opengeni service's Resend account; a deployment
 * with its own OPENGENI_RESEND_API_KEY must set a sender on a domain verified
 * in that account, or Resend refuses every send (the API warns at startup).
 */
export const DEFAULT_MANAGED_EMAIL_FROM = "Opengeni <auth@mail.opengeni.ai>";

/**
 * The speaker models the release workflows publish (docs/recordings.md),
 * pinned by manifest digest. A test keeps it equal to the worker's
 * SPEAKER_MODELS_ARTIFACT_REFERENCE, the Helm values and `.env.example`.
 */
export const DEFAULT_RECORDING_SPEAKER_MODELS_ARTIFACT =
  "ghcr.io/cloudgeni-ai/opengeni-speaker-models@sha256:0287043cbcf213230746edea7400052d68a2568f8c73eb065e1ba43c5b284134";
