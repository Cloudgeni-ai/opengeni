import { ObjectBodyIncompleteError } from "./object-body-incomplete";

/**
 * What a failed object storage request says about the store, read from the
 * provider SDK's own error (and its causes):
 *
 * - `unreachable`: the store could not be reached or could not answer right
 *   now (connection refused or reset, a name that does not resolve, a
 *   timeout, HTTP 5xx, 408 or 429, throttling). It is what an outage or a
 *   restart of the store looks like and passes by itself.
 * - `refused`: the store answered and turned the request down for a reason
 *   that waiting does not change (access denied, bad credentials, a missing
 *   bucket or object, another client error). It needs a person.
 * - `unknown`: neither can be told, including a found object whose bytes
 *   never arrived intact ({@link ObjectBodyIncompleteError}): the store
 *   answered, so it is not plainly unreachable, but one occurrence can still
 *   be a dropped connection, and a signature whose temporary credentials
 *   expired or could not be renewed ({@link CREDENTIAL_RENEWAL_NAMES}).
 */
export type ObjectStorageFailureKind = "unreachable" | "refused" | "unknown";

/** Socket and resolver codes from Node, undici and Bun for a request that got no answer. */
const UNREACHABLE_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_FAIL",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "EPIPE",
  "ENOTCONN",
  "EADDRNOTAVAIL",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  // Bun's own fetch and socket codes.
  "ConnectionRefused",
  "ConnectionClosed",
  "ConnectionReset",
  "FailedToOpenSocket",
  "Timeout",
  // Azure SDK: the request could not be sent at all.
  "REQUEST_SEND_ERROR",
]);

/**
 * Provider error names (S3 and S3-compatible stores, AWS STS, Azure) for a
 * store or credential service that is busy or failing. They win over the HTTP
 * status: S3 answers `RequestTimeout` and STS answers `Throttling` with 400.
 */
const UNREACHABLE_NAMES: ReadonlySet<string> = new Set([
  "TimeoutError",
  "RequestTimeout",
  "RequestTimeoutException",
  "InternalError",
  "ServiceUnavailable",
  "SlowDown",
  "ServerBusy",
  "OperationTimedOut",
  "InternalServerError",
  // Throttling, as the AWS SDK's own retry classification names it.
  "Throttling",
  "ThrottlingException",
  "ThrottledException",
  "RequestThrottled",
  "RequestThrottledException",
  "RequestLimitExceeded",
  "TooManyRequestsException",
  "BandwidthLimitExceeded",
  "PriorRequestNotComplete",
]);

/**
 * Temporary credentials that expired or could not be renewed just now: S3's
 * own answer to an expired session token, and AWS STS's answers while the SDK
 * renews a web identity (IRSA) role, which AWS documents as passing. With a
 * credential source that renews (the default chain on AWS), the next renewal
 * clears them; with a fixed session token they persist. Neither can be told
 * from the error, so they are `unknown` (a few retries), never `refused`,
 * whatever their HTTP status says.
 */
const CREDENTIAL_RENEWAL_NAMES: ReadonlySet<string> = new Set([
  "ExpiredToken",
  "TokenRefreshRequired",
  "ExpiredTokenException",
  "IDPCommunicationError",
  "IDPCommunicationErrorException",
]);

/** Provider error names (S3, Azure) for a request the store turned down for good. */
const REFUSED_NAMES: ReadonlySet<string> = new Set([
  "AccessDenied",
  "AllAccessDisabled",
  "AccountProblem",
  "InvalidAccessKeyId",
  "SignatureDoesNotMatch",
  "AuthorizationHeaderMalformed",
  "InvalidToken",
  "InvalidBucketName",
  "NoSuchBucket",
  "NoSuchKey",
  "NotFound",
  "PermanentRedirect",
  "InvalidObjectState",
  "AuthenticationFailed",
  "AuthorizationFailure",
  "AuthorizationPermissionMismatch",
  "InvalidAuthenticationInfo",
  "AccountIsDisabled",
  "ContainerNotFound",
  "BlobNotFound",
  "ResourceNotFound",
]);

/** The HTTP status a provider SDK error carries, when it has one. */
function httpStatus(error: object): number | undefined {
  const record = error as {
    $metadata?: { httpStatusCode?: unknown };
    statusCode?: unknown;
    status?: unknown;
    code?: unknown;
    response?: { status?: unknown };
  };
  for (const value of [
    record.$metadata?.httpStatusCode,
    record.statusCode,
    record.status,
    record.response?.status,
    // Google Cloud Storage's ApiError keeps the HTTP status in `code`.
    typeof record.code === "number" ? record.code : undefined,
  ]) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value < 600) {
      return value;
    }
  }
  return undefined;
}

function kindOfStatus(status: number): ObjectStorageFailureKind | undefined {
  if (status >= 500 || status === 408 || status === 429) return "unreachable";
  if (status >= 400) return "refused";
  return undefined;
}

function kindOfNode(node: object): ObjectStorageFailureKind | undefined {
  if (node instanceof ObjectBodyIncompleteError) return "unknown";
  const { name, code, errno } = node as { name?: unknown; code?: unknown; errno?: unknown };
  if (
    (typeof name === "string" && CREDENTIAL_RENEWAL_NAMES.has(name)) ||
    (typeof code === "string" && CREDENTIAL_RENEWAL_NAMES.has(code))
  ) {
    return "unknown";
  }
  if (
    (typeof name === "string" && UNREACHABLE_NAMES.has(name)) ||
    (typeof code === "string" && UNREACHABLE_NAMES.has(code))
  ) {
    return "unreachable";
  }
  const status = httpStatus(node);
  if (status !== undefined) {
    const kind = kindOfStatus(status);
    if (kind) return kind;
  }
  if (typeof code === "string") {
    if (UNREACHABLE_CODES.has(code) || code.startsWith("UND_ERR_")) return "unreachable";
    if (REFUSED_NAMES.has(code)) return "refused";
  }
  if (typeof errno === "string" && UNREACHABLE_CODES.has(errno)) return "unreachable";
  if (typeof name === "string" && REFUSED_NAMES.has(name)) return "refused";
  // AWS SDK v3 marks transient service and transport errors it gave up on.
  const retryable = (node as { $retryable?: unknown }).$retryable;
  if (retryable && typeof retryable === "object") return "unreachable";
  return undefined;
}

/**
 * Classify an error thrown by an {@link import("./index").ObjectStorage} read.
 * Walks the error's causes (and an AggregateError's errors, as Node throws for
 * a host with several addresses): a refusal anywhere wins, because waiting
 * cannot change it; otherwise any sign of an unreachable store wins.
 */
export function classifyObjectStorageFailure(error: unknown): ObjectStorageFailureKind {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  let unreachable = false;
  let unknown = false;
  while (queue.length > 0 && seen.size < 16) {
    const node = queue.shift();
    if (!node || typeof node !== "object" || seen.has(node)) continue;
    seen.add(node);
    const kind = kindOfNode(node);
    if (kind === "refused") return "refused";
    if (kind === "unreachable") unreachable = true;
    // A found object's incomplete body says the store answered, and an
    // expired or unrenewed credential says nothing about the store; neither's
    // cause (often a reset mid-body) may make it read as an outage.
    if (kind === "unknown") {
      unknown = true;
      continue;
    }
    const errors = (node as { errors?: unknown }).errors;
    if (Array.isArray(errors)) queue.push(...errors);
    queue.push((node as { cause?: unknown }).cause);
  }
  if (unknown) return "unknown";
  return unreachable ? "unreachable" : "unknown";
}
