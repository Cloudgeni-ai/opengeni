/**
 * Amazon SES v2 SendEmail with the AWS SDK default credential chain
 * (environment, profile, IRSA, EKS Pod Identity, ECS task role, EC2 instance
 * role), so a deployment sends managed email without a stored key.
 */
import { createHash, createHmac } from "node:crypto";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";

export interface SesCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}
export type SesCredentialProvider = () => Promise<SesCredentials>;

export type SesEmail = {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  configurationSet?: string;
};

/**
 * What SES answered. `errorName` is the AWS error type (for example
 * MessageRejected), never SES's message text, which can echo addresses.
 */
export type SesSendResult =
  | { kind: "sent"; messageId: string | null }
  | { kind: "answered"; statusCode: number; errorName: string | null }
  | { kind: "no_credentials"; errorName: string }
  | { kind: "no_answer"; errorName: string };

type SourceData = string | ArrayBuffer | ArrayBufferView;
const bytes = (data: SourceData): string | Uint8Array =>
  typeof data === "string"
    ? data
    : ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);

class Sha256 {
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

const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SEND_TIMEOUT_MS = 10_000;
const CREDENTIALS_TIMEOUT_MS = 10_000;

/**
 * The default chain with bounded network lookups: STS (web identity / IRSA)
 * and the metadata services give up instead of waiting forever.
 */
function defaultCredentials(): SesCredentialProvider {
  return defaultProvider({
    timeout: 2_000,
    maxRetries: 1,
    clientConfig: {
      requestHandler: {
        connectionTimeout: 3_000,
        requestTimeout: 5_000,
        throwOnRequestTimeout: true,
      },
    },
  }) as SesCredentialProvider;
}

class CredentialsTimeoutError extends Error {
  override name = "CredentialsTimeout";
}

/** The AWS error type of an SES error answer, without its namespace or URL. */
function sesErrorName(response: Response, body: unknown): string | null {
  const candidates = [
    response.headers.get("x-amzn-errortype"),
    body && typeof body === "object" && "__type" in body ? String(body.__type) : null,
  ];
  for (const candidate of candidates) {
    const name = candidate?.split(":")[0]?.split("#").pop()?.trim();
    if (name && ERROR_NAME_PATTERN.test(name)) return name;
  }
  return null;
}

export class SesClient {
  private credentials: SesCredentialProvider | undefined;
  private readonly endpoint: URL;

  constructor(
    private readonly options: {
      region: string;
      endpointUrl?: string;
      credentials?: SesCredentialProvider;
      credentialsTimeoutMs?: number;
      fetch?: typeof globalThis.fetch;
    },
  ) {
    this.credentials = options.credentials;
    this.endpoint = new URL(
      "/v2/email/outbound-emails",
      options.endpointUrl ?? `https://email.${options.region}.amazonaws.com`,
    );
  }

  async send(email: SesEmail): Promise<SesSendResult> {
    let identity: SesCredentials;
    // The SDK provider memoizes and refreshes temporary credentials, including
    // an in-flight lookup. A lookup that outlives the deadline is dropped with
    // its provider, so the next send starts a fresh one instead of waiting on it.
    const provider = (this.credentials ??= this.options.credentials ?? defaultCredentials());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      identity = await Promise.race([
        provider(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new CredentialsTimeoutError("AWS credentials lookup timed out")),
            this.options.credentialsTimeoutMs ?? CREDENTIALS_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      if (error instanceof CredentialsTimeoutError && this.credentials === provider) {
        this.credentials = undefined;
      }
      return { kind: "no_credentials", errorName: errorName(error, "CredentialsProviderError") };
    } finally {
      clearTimeout(timer);
    }
    const body = JSON.stringify({
      FromEmailAddress: email.from,
      Destination: { ToAddresses: [email.to] },
      Content: {
        Simple: {
          Subject: { Data: email.subject, Charset: "UTF-8" },
          Body: {
            Text: { Data: email.text, Charset: "UTF-8" },
            Html: { Data: email.html, Charset: "UTF-8" },
          },
        },
      },
      ...(email.configurationSet ? { ConfigurationSetName: email.configurationSet } : {}),
    });
    const signed = await new SignatureV4({
      credentials: identity,
      region: this.options.region,
      service: "ses",
      sha256: Sha256,
    }).sign({
      method: "POST",
      protocol: this.endpoint.protocol,
      hostname: this.endpoint.hostname,
      ...(this.endpoint.port ? { port: Number(this.endpoint.port) } : {}),
      path: this.endpoint.pathname,
      headers: { host: this.endpoint.host, "content-type": "application/json" },
      body,
    });
    const { host: _host, ...headers } = signed.headers;
    let response: Response;
    let answer: unknown = null;
    try {
      response = await (this.options.fetch ?? globalThis.fetch)(this.endpoint, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      const text = await response.text();
      try {
        answer = text ? JSON.parse(text) : null;
      } catch {
        answer = null;
      }
    } catch (error) {
      return { kind: "no_answer", errorName: errorName(error, "transport_error") };
    }
    if (response.ok) {
      const messageId =
        answer && typeof answer === "object" && "MessageId" in answer
          ? String(answer.MessageId)
          : null;
      return { kind: "sent", messageId };
    }
    return {
      kind: "answered",
      statusCode: response.status,
      errorName: sesErrorName(response, answer),
    };
  }
}

function errorName(error: unknown, fallback: string): string {
  const name = error instanceof Error ? error.name : "";
  return ERROR_NAME_PATTERN.test(name) ? name : fallback;
}
