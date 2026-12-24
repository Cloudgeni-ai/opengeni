/**
 * One STS AssumeRole call, shared by Amazon Bedrock attribution and
 * workspace AWS role run credentials. The caller supplies the AWS identity
 * that signs (normally the deployment's SDK default chain: EC2 instance
 * profile, EKS IRSA/Pod Identity, ECS task role, environment or profile), or
 * an Opengeni-signed web identity token for AssumeRoleWithWebIdentity.
 */
import { createHash, createHmac } from "node:crypto";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}
export type AwsCredentialProvider = () => Promise<AwsCredentials>;

let deploymentProvider: AwsCredentialProvider | undefined;
/**
 * The process's own AWS identity from the SDK default chain (environment,
 * profile, ECS/EKS web identity or Pod Identity, EC2 instance profile). The
 * SDK provider memoizes it and refreshes it before it expires.
 */
export function awsDeploymentCredentials(): AwsCredentialProvider {
  deploymentProvider ??= defaultProvider() as AwsCredentialProvider;
  return deploymentProvider;
}

type SourceData = string | ArrayBuffer | ArrayBufferView;
const bytes = (data: SourceData): string | Uint8Array =>
  typeof data === "string"
    ? data
    : ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);

/** SHA-256 / HMAC-SHA-256 for the SigV4 signer, from node:crypto. */
export class Sha256 {
  private hash;
  constructor(private readonly secret?: SourceData) {
    this.hash = secret ? createHmac("sha256", bytes(secret)) : createHash("sha256");
  }
  update(data: SourceData): void {
    this.hash.update(bytes(data));
  }
  async digest(): Promise<Uint8Array> {
    return new Uint8Array(this.hash.digest());
  }
  reset(): void {
    this.hash = this.secret ? createHmac("sha256", bytes(this.secret)) : createHash("sha256");
  }
}

export const AWS_STS_TIMEOUT_MS = 10_000;

/**
 * Why an AssumeRole call failed:
 * - `identity`: the signing identity could not produce credentials;
 * - `network`: STS could not be reached or did not answer in time;
 * - `refused`: STS answered with an error (`code`/`stsMessage` from its body).
 */
export class AwsStsError extends Error {
  constructor(
    message: string,
    readonly kind: "identity" | "network" | "refused",
    readonly details: { code?: string; stsMessage?: string; status?: number } = {},
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AwsStsError";
  }
}

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

export function awsXmlField(xml: string, name: string): string | undefined {
  const raw = new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(xml)?.[1];
  return raw?.replace(/&(amp|lt|gt|quot|apos);/gu, (_, entity: string) => XML_ENTITIES[entity]!);
}

const AWS_REGION_NAME = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/u;
// STS answers are a few kilobytes; never buffer more from a misbehaving endpoint.
const MAX_STS_RESPONSE_BYTES = 64 * 1024;

/** An AWS region name such as `eu-north-1`; anything else never becomes a hostname. */
export function isAwsRegionName(region: string): boolean {
  return AWS_REGION_NAME.test(region);
}

/** The regional STS endpoint, including the China partition's domain. */
export function awsStsEndpoint(region: string): URL {
  if (!isAwsRegionName(region)) throw new TypeError("not an AWS region name");
  const domain = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
  return new URL(`https://sts.${region}.${domain}/`);
}

/** A response's text, up to 64 KB; the rest is never buffered. */
export async function boundedAwsText(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_STS_RESPONSE_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  // Not awaited: a transport whose cancel never settles must not hold the request.
  void reader.cancel().catch(() => undefined);
  return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, MAX_STS_RESPONSE_BYTES));
}

export type AssumeAwsRoleInput = {
  region: string;
  roleArn: string;
  roleSessionName: string;
  externalId?: string;
  durationSeconds?: number;
} & (
  | { credentials: AwsCredentialProvider; webIdentityToken?: undefined }
  /** AssumeRoleWithWebIdentity: the token is the proof, so the call is unsigned. */
  | { webIdentityToken: string; credentials?: undefined }
) & {
    fetch?: typeof globalThis.fetch;
    /** Test seam: a mocked STS endpoint. */
    endpoint?: URL;
    timeoutMs?: number;
  };

export type AssumedAwsRoleCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration?: Date;
};

/** SigV4 headers for one AWS request, signed with `credentials`. */
export async function signAwsRequest(input: {
  credentials: AwsCredentials;
  region: string;
  service: string;
  url: URL;
  headers: Record<string, string>;
  body: string;
}): Promise<Record<string, string>> {
  const { url } = input;
  const signed = await new SignatureV4({
    credentials: input.credentials,
    region: input.region,
    service: input.service,
    sha256: Sha256,
  }).sign({
    method: "POST",
    protocol: url.protocol,
    hostname: url.hostname,
    ...(url.port ? { port: Number(url.port) } : {}),
    path: url.pathname,
    headers: { host: url.host, ...input.headers },
    body: input.body,
  });
  const { host: _host, ...headers } = signed.headers;
  return headers;
}

/** RFC 3986 encoding, as SigV4 canonicalizes a query string. */
const awsUriEncode = (value: string) =>
  encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * A SigV4 presigned GET URL, such as a WebSocket URL a client opens itself
 * (`wss:` keeps its scheme). Only the host header is signed and the payload
 * is the empty string's hash, as AWS's WebSocket APIs expect. The URL holds
 * the credentials' access key id and session token, never the secret key.
 */
export async function presignAwsUrl(input: {
  credentials: AwsCredentials;
  region: string;
  service: string;
  url: URL;
  /** At most 300 for most AWS WebSocket APIs. */
  expiresInSeconds: number;
  signingDate?: Date;
}): Promise<URL> {
  const { url } = input;
  const query: Record<string, string> = {};
  for (const [name, value] of url.searchParams) query[name] = value;
  const presigned = await new SignatureV4({
    credentials: input.credentials,
    region: input.region,
    service: input.service,
    sha256: Sha256,
  }).presign(
    {
      method: "GET",
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.port ? { port: Number(url.port) } : {}),
      path: url.pathname,
      query,
      headers: { host: url.host },
    },
    {
      expiresIn: input.expiresInSeconds,
      ...(input.signingDate ? { signingDate: input.signingDate } : {}),
    },
  );
  const signed = new URL(url.toString());
  signed.search = Object.entries(presigned.query ?? {})
    .flatMap(([name, value]) =>
      (Array.isArray(value) ? value : [value]).map(
        (item) => `${awsUriEncode(name)}=${awsUriEncode(String(item ?? ""))}`,
      ),
    )
    .join("&");
  return signed;
}

export async function assumeAwsRole(input: AssumeAwsRoleInput): Promise<AssumedAwsRoleCredentials> {
  const url = input.endpoint ?? awsStsEndpoint(input.region);
  const webIdentity = input.webIdentityToken !== undefined;
  const action = webIdentity ? "AssumeRoleWithWebIdentity" : "AssumeRole";
  const body = new URLSearchParams({
    Action: action,
    Version: "2011-06-15",
    RoleArn: input.roleArn,
    RoleSessionName: input.roleSessionName,
    DurationSeconds: String(input.durationSeconds ?? 3600),
    ...(webIdentity ? { WebIdentityToken: input.webIdentityToken! } : {}),
    ...(!webIdentity && input.externalId ? { ExternalId: input.externalId } : {}),
  }).toString();
  const contentType = { "content-type": "application/x-www-form-urlencoded" };
  let headers: Record<string, string> = contentType;
  if (!webIdentity) {
    let identity: AwsCredentials;
    try {
      identity = await input.credentials!();
    } catch (error) {
      throw new AwsStsError(
        `no AWS credentials to sign with (${error instanceof Error ? error.name : "unknown error"})`,
        "identity",
        {},
        { cause: error },
      );
    }
    headers = await signAwsRequest({
      credentials: identity,
      region: input.region,
      service: "sts",
      url,
      headers: contentType,
      body,
    });
  }
  let response: Response;
  let xml: string;
  try {
    response = await (input.fetch ?? globalThis.fetch)(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(input.timeoutMs ?? AWS_STS_TIMEOUT_MS),
    });
    xml = await boundedAwsText(response);
  } catch (error) {
    throw new AwsStsError(
      `could not reach STS (${error instanceof Error ? error.name : "network error"})`,
      "network",
      {},
      { cause: error },
    );
  }
  const accessKeyId = awsXmlField(xml, "AccessKeyId");
  const secretAccessKey = awsXmlField(xml, "SecretAccessKey");
  const sessionToken = awsXmlField(xml, "SessionToken");
  const expiration = awsXmlField(xml, "Expiration");
  if (!response.ok || !accessKeyId || !secretAccessKey || !sessionToken) {
    const code = awsXmlField(xml, "Code");
    const stsMessage = awsXmlField(xml, "Message");
    throw new AwsStsError(
      `STS refused ${action} (${code ?? `HTTP ${response.status}`})`,
      "refused",
      {
        ...(code ? { code } : {}),
        ...(stsMessage ? { stsMessage } : {}),
        status: response.status,
      },
    );
  }
  const expiresAt = expiration ? new Date(expiration) : undefined;
  return {
    accessKeyId,
    secretAccessKey,
    sessionToken,
    ...(expiresAt && Number.isFinite(expiresAt.getTime()) ? { expiration: expiresAt } : {}),
  };
}
