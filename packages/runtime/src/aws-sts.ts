/**
 * STS AssumeRole over SigV4 and fetch, shared by Bedrock attribution and
 * native cloud identity for run credentials
 * (docs/design/native-cloud-identity.md). The caller's own identity normally
 * comes from the AWS SDK default chain (IRSA, EKS Pod Identity, ECS task
 * role, instance role, environment or profile).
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

let processCredentials: AwsCredentialProvider | undefined;
/** This process's AWS identity; the SDK provider memoizes and refreshes it. */
export function defaultAwsCredentials(): AwsCredentialProvider {
  processCredentials ??= defaultProvider() as AwsCredentialProvider;
  return processCredentials;
}

export function xmlField(xml: string, name: string): string | undefined {
  return new RegExp(`<${name}>([^<]*)</${name}>`, "u").exec(xml)?.[1];
}

/** Keep AWS account ids out of messages people see in a chat. */
export function redactAccountIds(text: string): string {
  return text.replace(/(?<![\d])\d{12}(?![\d])/gu, "<account>");
}

/** The STS endpoint of a region (China regions have their own domain). */
export function stsEndpoint(region: string): URL {
  const domain = region.startsWith("cn-") ? "amazonaws.com.cn" : "amazonaws.com";
  return new URL(`https://sts.${region}.${domain}/`);
}

/**
 * A failed AssumeRole: `unreachable` when STS gave no answer, else the STS
 * error code (such as `AccessDenied`) or `HTTP <status>`. The message never
 * holds the role's account id.
 */
export class AwsAssumeRoleError extends Error {
  constructor(
    readonly code: string,
    readonly unreachable: boolean,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "AwsAssumeRoleError";
  }
}

export type AssumeAwsRoleInput = {
  region: string;
  roleArn: string;
  sessionName: string;
  /** 900 to 43,200; STS caps a chained role session at 3,600. */
  durationSeconds?: number;
  externalId?: string;
  /** Session tags; the role's trust policy must allow `sts:TagSession`. */
  tags?: Readonly<Record<string, string>>;
  /** The caller's own identity. */
  credentials: AwsCredentialProvider;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
};

const STS_TIMEOUT_MS = 10_000;

export async function assumeAwsRole(
  input: AssumeAwsRoleInput,
): Promise<AwsCredentials & { sessionToken: string }> {
  const url = stsEndpoint(input.region);
  const params = new URLSearchParams({
    Action: "AssumeRole",
    Version: "2011-06-15",
    RoleArn: input.roleArn,
    RoleSessionName: input.sessionName,
    DurationSeconds: String(input.durationSeconds ?? 3600),
  });
  if (input.externalId) params.set("ExternalId", input.externalId);
  Object.entries(input.tags ?? {}).forEach(([key, value], index) => {
    params.set(`Tags.member.${index + 1}.Key`, key);
    params.set(`Tags.member.${index + 1}.Value`, value);
  });
  const body = params.toString();
  const role = redactAccountIds(input.roleArn);
  // A missing or broken caller identity fails here with its own error.
  const signed = await new SignatureV4({
    credentials: input.credentials,
    region: input.region,
    service: "sts",
    sha256: Sha256,
  }).sign({
    method: "POST",
    protocol: "https:",
    hostname: url.hostname,
    path: "/",
    headers: { host: url.host, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const { host: _host, ...headers } = signed.headers;
  let response: Response;
  let xml: string;
  try {
    response = await (input.fetch ?? globalThis.fetch)(url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(input.timeoutMs ?? STS_TIMEOUT_MS),
    });
    xml = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.name : "network error";
    throw new AwsAssumeRoleError(
      "unreachable",
      true,
      `could not reach STS in ${input.region} to assume ${role} (${reason})`,
      { cause: error },
    );
  }
  const accessKeyId = xmlField(xml, "AccessKeyId");
  const secretAccessKey = xmlField(xml, "SecretAccessKey");
  const sessionToken = xmlField(xml, "SessionToken");
  const expiration = xmlField(xml, "Expiration");
  if (!response.ok || !accessKeyId || !secretAccessKey || !sessionToken) {
    const code = xmlField(xml, "Code") ?? `HTTP ${response.status}`;
    throw new AwsAssumeRoleError(code, false, `could not assume ${role} (${code})`);
  }
  return {
    accessKeyId,
    secretAccessKey,
    sessionToken,
    ...(expiration ? { expiration: new Date(expiration) } : {}),
  };
}
