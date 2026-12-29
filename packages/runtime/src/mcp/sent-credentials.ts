import { scrubClientErrorText } from "@opengeni/contracts/client-error-report";
import {
  SECRET_OUTPUT_REDACTION_MIN_CHARS,
  SecretOutputRedactor,
  SecretRedactionKey,
  secretRedactionEntriesFor,
} from "@opengeni/vaults";

/**
 * What Opengeni sent to one tool server, so it can be taken out of what that
 * server answers before the answer is stored, logged, or shown. The matching
 * is the one saved secrets use in tool output (`SecretOutputRedactor`): exact
 * values and their JSON, percent and base64 forms, from 8 characters.
 *
 * `sent` covers every value sent and is for a failed setup, whose text only
 * people read. `credential` covers what is certainly a credential and is for
 * tool calls, whose results the model reads: a tenant or project name that a
 * server was sent must stay in its ordinary answers.
 */
type SentValueUse = "sent" | "credential";

const LABEL = "tool server credential";
const MAX_VALUES = 64;

/** Request headers with nothing of the account's in them. */
const PLAIN_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "connection",
  "content-length",
  "content-type",
  "host",
  "last-event-id",
  "mcp-method",
  "mcp-name",
  "mcp-protocol-version",
  "mcp-session-id",
  "user-agent",
]);
const CREDENTIAL_NAME =
  /auth(?!or(?!i))|token|key(?!space|word|board)|secret|passw|pwd|cookie|credential|signature|sig$|assertion|jwt|session|bearer|calling-workspace/i;
const AUTH_SCHEME = /^[A-Za-z][A-Za-z0-9_-]*\s+(?=\S)/u;
/** Names that describe a credential or its owner, such as `X-Auth-Username`. */
const PLAIN_NAME = /(?:user|user-?_?name|email|type|scheme|mode|region)$/i;
const SESSION_COOKIE = /sid$|sess/i;
/** A path segment or cookie that is an id or a token rather than a plain word. */
const OPAQUE_VALUE = /^(?=.*\d)(?=.*[A-Za-z]).{16,}$/u;
const HEX = /^[0-9a-f-]+$/iu;

const isCredentialName = (name: string) => CREDENTIAL_NAME.test(name) && !PLAIN_NAME.test(name);

let processKey: SecretRedactionKey | undefined;

/** A value that is a token by its own shape; a hexadecimal run is as often an id. */
const looksLikeCredential = (value: string) =>
  !HEX.test(value) && scrubClientErrorText(value) !== value;

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export class McpSentCredentials {
  /** Raw values in this process's memory only, oldest first. */
  private readonly values = new Map<string, SentValueUse>();
  private readonly redactors = new Map<SentValueUse, SecretOutputRedactor>();

  /** `ownServer`: one of Opengeni's own, whose address holds only ids. */
  constructor(private readonly ownServer = false) {}

  /** Records a request's address and headers as they go out. */
  record(input: string | URL | Request, init?: RequestInit): void {
    this.recordUrl(input instanceof Request ? input.url : String(input));
    this.recordHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  }

  recordHeaders(headers: RequestInit["headers"] | undefined): void {
    if (!headers) return;
    for (const [name, value] of new Headers(headers)) {
      if (PLAIN_HEADERS.has(name)) continue;
      const use: SentValueUse =
        isCredentialName(name) && !name.startsWith("idempotency") ? "credential" : "sent";
      const scheme = AUTH_SCHEME.exec(value)?.[0] ?? "";
      const credential = value.slice(scheme.length).trim();
      // `Bearer` and the like stay readable, unless what follows is too short to match alone.
      const whole =
        !scheme ||
        !name.endsWith("authorization") ||
        credential.length < SECRET_OUTPUT_REDACTION_MIN_CHARS;
      if (whole) this.add(value, use);
      if (name === "cookie") {
        for (const pair of value.split(";")) this.addCookie(pair);
        continue;
      }
      if (!scheme) continue;
      this.add(credential, use);
      if (scheme.trim().toLowerCase() === "basic") this.addBasic(credential);
    }
  }

  private recordUrl(address: string): void {
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return;
    }
    this.addAccount(decoded(url.username), decoded(url.password));
    for (const pair of url.search.slice(1).split("&")) {
      const cut = pair.indexOf("=");
      if (cut < 0) continue;
      const raw = pair.slice(cut + 1);
      const use = isCredentialName(decoded(pair.slice(0, cut))) ? "credential" : "sent";
      this.add(raw, use);
      this.add(decoded(raw.replace(/\+/gu, " ")), use);
    }
    if (this.ownServer) return;
    for (const segment of url.pathname.split("/")) {
      const value = decoded(segment);
      if (OPAQUE_VALUE.test(value)) this.add(value, "sent");
    }
  }

  /** Cookies also carry plain settings, such as a workspace's name. */
  private addCookie(pair: string): void {
    const cut = pair.indexOf("=");
    const name = pair.slice(0, Math.max(cut, 0)).trim();
    const value = pair.slice(cut + 1).trim();
    const credential =
      isCredentialName(name) || SESSION_COOKIE.test(name) || OPAQUE_VALUE.test(value);
    this.add(value, credential ? "credential" : "sent");
  }

  private addBasic(encoded: string): void {
    const pair = Buffer.from(encoded, "base64").toString("utf8");
    const cut = pair.indexOf(":");
    if (cut < 0) return;
    this.add(pair, "credential");
    this.addAccount(pair.slice(0, cut), pair.slice(cut + 1));
  }

  /** A user name without a password is the credential itself. */
  private addAccount(username: string, password: string): void {
    this.add(username, password ? "sent" : "credential");
    this.add(password, "credential");
  }

  private add(raw: string, use: SentValueUse): void {
    const value = raw.trim();
    if (value.length < SECRET_OUTPUT_REDACTION_MIN_CHARS) return;
    const known = this.values.get(value);
    const next =
      known === "credential" || use === "credential" || looksLikeCredential(value)
        ? "credential"
        : "sent";
    // Most recently sent last, so a refreshed credential pushes out the oldest.
    this.values.delete(value);
    this.values.set(value, next);
    if (this.values.size > MAX_VALUES) this.values.delete(this.values.keys().next().value!);
    if (known !== next) this.redactors.clear();
  }

  private redactor(use: SentValueUse): SecretOutputRedactor {
    let redactor = this.redactors.get(use);
    if (!redactor) {
      const key = (processKey ??= new SecretRedactionKey(null));
      const values = [...this.values]
        .filter(([, kind]) => use === "sent" || kind === "credential")
        .map(([value]) => ({
          itemName: LABEL,
          fieldName: "",
          fieldKind: "concealed" as const,
          material: { type: "text" as const, value },
        }));
      redactor = new SecretOutputRedactor(key, secretRedactionEntriesFor(key, values));
      this.redactors.set(use, redactor);
    }
    return redactor;
  }

  /** A tool's result; the same object when it repeats nothing. */
  redactResult<T>(result: T): T {
    return this.redactor("credential").redact(result);
  }

  /** Redacts a thrown error in place, so its class and marks still classify it. */
  redactError<T>(error: T, use: SentValueUse): T {
    return this.redactor(use).redactError(error);
  }

  /**
   * A refusal's `www-authenticate` names scopes and a resource that sign-in
   * requests show, so it is read only after redaction.
   */
  redactChallenge(response: Response): Response {
    const challenge = response.ok ? null : response.headers.get("www-authenticate");
    if (!challenge) return response;
    const redacted = this.redactor("credential").redactText(challenge);
    if (redacted === challenge) return response;
    const headers = new Headers(response.headers);
    headers.set("www-authenticate", redacted);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}
