import { runInEventLoopSlices } from "@opengeni/observability";
import {
  SECRET_OUTPUT_REDACTION_MAX_WORK,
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
/** Headers that copy a tool call's own arguments, which are the model's. */
const ARGUMENT_HEADER_PREFIX = "mcp-param-";
/**
 * Names whose value is a credential. The last word decides: `X-Auth-Token` is
 * one, while `X-Token-Type` and `X-Auth-Region` are settings.
 */
const CREDENTIAL_NAME =
  /(?:auth|authorization|token|secret|password|passwd|passphrase|pwd|credentials?|signature|sig|assertion|jwt|bearer|session|session[-_]?id|secret[-_]?id|calling-workspace)$/i;
const KEY_NAME = /key$/i;
/** What may follow the word that decides, as in `X-Api-Key-V2` and `X-Access-Tokens`. */
const NAME_ENDING = /(?:[-_.]value|[-_.]?v?\d+|(?<=token|key|secret|credential)s)$/i;
/** Keys that name a thing. */
const PLAIN_KEY_NAME =
  /(?:issue|region|language|locale|idempotency|dedupe|cache|partition|sort|primary|foreign|routing|object|public)[-_.]?key$/i;
/** Keys that name an account (`acme-billing`) or belong to it (a random value). */
const ACCOUNT_KEY_NAME =
  /(?:project|workspace|space|tenant|team|org|organi[sz]ation|customer)[-_.]?key$/i;
const SESSION_COOKIE = /(?:sid|sess)$/i;
/** Names of what a sign-in supplies beside its credential, such as the account's workspace. */
const SUPPLIED_PLAIN_NAME =
  /(?:id|name|user|email|url|uri|host|domain|region|version|type|workspace|space|tenant|project|org|organi[sz]ation|account|customer|team|site|env|environment)$/i;
const AUTH_SCHEME = /^[A-Za-z][A-Za-z0-9_-]*\s+(?=\S)/u;
/** A path segment or supplied header that is an id or a token rather than a plain word. */
const OPAQUE_VALUE = /^(?=.*\d)(?=.*[A-Za-z]).{16,}$/u;
/** Published token formats: a value sent under any name is a credential in one of these. */
const TOKEN_FORMAT =
  /^(?:(?:sk-|gh[oprsu]_|github_pat_|glpat-|xox[abdeoprs]-|xapp-)[A-Za-z0-9_%-]{8,}|(?:[rs]k_(?:live|test)_|hf_|npm_|lin_api_|ntn_|dop_v1_|figd_|ATATT)[A-Za-z0-9_=-]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/u;
/** Passwords that only fill the field beside a token given as the user name. */
const PLACEHOLDER_PASSWORD = /^(?:x|x-oauth-basic|api_token)?$/i;
/** Words also used as a filler, or as a poor password beside an ordinary user name. */
const FILLER_PASSWORD = /^(?:.{0,7}|password|api[-_]?token)$/iu;

/** Letters and digits mixed without a break, as in a generated key; not `portal-2026` or a UUID. */
const isRandom = (value: string) =>
  (value.match(/[A-Za-z0-9]{16,}/gu) ?? []).some(
    (run) => (run.match(/\d(?=[A-Za-z])|[A-Za-z](?=\d)/gu) ?? []).length >= 3,
  );

function isCredentialName(fullName: string, value: string): boolean {
  const name = fullName.replace(NAME_ENDING, "");
  if (CREDENTIAL_NAME.test(name)) return true;
  if (!KEY_NAME.test(name) || PLAIN_KEY_NAME.test(name)) return false;
  return !ACCOUNT_KEY_NAME.test(name) || isRandom(value);
}

/** A server decides how much there is to scan, so other work goes on meanwhile. */
const inSlices = async <T>(steps: Generator<void, T, void>) =>
  (await runInEventLoopSlices("tool server answer redaction", steps)) as T;

let processKey: SecretRedactionKey | undefined;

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

  private readonly ownServer: boolean;
  private readonly secretHeaders: boolean;
  private readonly configuredHeaders: ReadonlySet<string> | undefined;

  /**
   * `ownServer`: one of Opengeni's own, whose address holds only ids.
   * `secretHeaders`: every header is a credential, whatever its name or value.
   * `configuredHeaders`: for a connected account, the headers that come from
   * the server's settings; its sign-in supplies the others, under any name.
   */
  constructor(
    options: {
      ownServer?: boolean;
      secretHeaders?: boolean;
      configuredHeaders?: readonly string[];
    } = {},
  ) {
    this.ownServer = options.ownServer ?? false;
    this.secretHeaders = options.secretHeaders ?? false;
    this.configuredHeaders =
      options.configuredHeaders &&
      new Set(options.configuredHeaders.map((name) => name.toLowerCase()));
  }

  /** Records a request's address and headers as they go out. */
  record(input: string | URL | Request, init?: RequestInit): void {
    this.recordUrl(input instanceof Request ? input.url : String(input));
    this.recordHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  }

  recordHeaders(headers: RequestInit["headers"] | undefined): void {
    if (!headers) return;
    for (const [name, value] of new Headers(headers)) {
      if (PLAIN_HEADERS.has(name) || name.startsWith(ARGUMENT_HEADER_PREFIX)) continue;
      if (name === "cookie") {
        this.add(value, this.secretHeaders ? "credential" : "sent");
        for (const pair of value.split(";")) this.addCookie(pair);
        continue;
      }
      // A sign-in can also supply a plain setting, such as an API version.
      const supplied =
        this.configuredHeaders?.has(name) === false &&
        !SUPPLIED_PLAIN_NAME.test(name) &&
        OPAQUE_VALUE.test(value);
      const use: SentValueUse =
        this.secretHeaders || isCredentialName(name, value) || supplied ? "credential" : "sent";
      const scheme = AUTH_SCHEME.exec(value)?.[0] ?? "";
      const credential = value.slice(scheme.length).trim();
      // `Bearer` and the like stay readable, unless what follows is too short to match alone.
      const whole =
        !scheme ||
        !name.endsWith("authorization") ||
        credential.length < SECRET_OUTPUT_REDACTION_MIN_CHARS;
      if (whole) this.add(value, use);
      if (use === "credential") this.addParts(credential);
      if (!scheme) continue;
      this.add(credential, use);
      if (scheme.trim().toLowerCase() === "basic") this.addBasic(credential);
    }
  }

  /** Records a secret sent inside a request's body, such as a webhook's signing key. */
  recordSecret(secret: string): void {
    this.add(secret, "credential");
    // A standard webhook secret is the key in base64 after this prefix.
    this.add(secret.replace(/^whsec_/u, ""), "credential");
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
      const use = isCredentialName(decoded(pair.slice(0, cut)), raw) ? "credential" : "sent";
      this.add(raw, use);
      this.add(decoded(raw.replace(/\+/gu, " ")), use);
    }
    if (this.ownServer) return;
    for (const segment of url.pathname.split("/")) {
      const value = decoded(segment);
      if (OPAQUE_VALUE.test(value)) this.add(value, "sent");
    }
  }

  /** `Token token="x"` and `ApiKey id:x`: a server may repeat only the `x`. */
  private addParts(credential: string): void {
    for (const part of credential.split(/[\s,;]+/u)) {
      const [, name = "", mark = "", rest = ""] = /^([^=:]+)([=:])(.*)$/u.exec(part) ?? [];
      const value = rest.replace(/^"|"$/gu, "");
      this.add(value, mark === ":" || isCredentialName(name, value) ? "credential" : "sent");
    }
  }

  /** Cookies also carry plain settings, such as a workspace's name. */
  private addCookie(pair: string): void {
    const cut = pair.indexOf("=");
    const name = pair.slice(0, Math.max(cut, 0)).trim();
    const value = pair.slice(cut + 1).trim();
    const credential =
      this.secretHeaders || isCredentialName(name, value) || SESSION_COOKIE.test(name);
    this.add(value, credential ? "credential" : "sent");
  }

  private addBasic(encoded: string): void {
    const pair = Buffer.from(encoded, "base64").toString("utf8");
    const cut = pair.indexOf(":");
    if (cut < 0) return;
    this.add(pair, "credential");
    this.addAccount(pair.slice(0, cut), pair.slice(cut + 1));
  }

  /** A user name without a real password is the credential itself. */
  private addAccount(username: string, password: string): void {
    const token =
      PLACEHOLDER_PASSWORD.test(password) || (FILLER_PASSWORD.test(password) && isRandom(username));
    this.add(username, token ? "credential" : "sent");
    this.add(password, "credential");
  }

  private add(raw: string, use: SentValueUse): void {
    const value = raw.trim();
    if (value.length < SECRET_OUTPUT_REDACTION_MIN_CHARS) return;
    const known = this.values.get(value);
    const next =
      known === "credential" || use === "credential" || TOKEN_FORMAT.test(value)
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
      redactor = new SecretOutputRedactor(
        key,
        secretRedactionEntriesFor(key, values),
        SECRET_OUTPUT_REDACTION_MAX_WORK,
      );
      this.redactors.set(use, redactor);
    }
    return redactor;
  }

  /** A tool's result; the same object when it repeats nothing. */
  async redactResult<T>(result: T): Promise<T> {
    return await inSlices(this.redactor("credential").redactSteps(result));
  }

  /**
   * A server's tool list, whose descriptions and schemas the model reads: the
   * same array when it repeats nothing. Names stay, as calls need them.
   */
  async redactTools<T extends { name?: unknown }>(tools: T[]): Promise<T[]> {
    const redacted = await this.redactResult(tools);
    if (redacted === tools) return tools;
    return redacted.map((tool, index) =>
      tool === tools[index] ? tool : { ...tool, name: tools[index]!.name },
    );
  }

  /** A failed request's stored error texts, which only people read. */
  async redactCopy<T>(copy: T): Promise<T> {
    return await inSlices(this.redactor("sent").redactSteps(copy));
  }

  /** Redacts a thrown error in place, so its class and marks still classify it. */
  async redactError<T>(error: T, use: SentValueUse): Promise<T> {
    return await inSlices(this.redactor(use).redactErrorSteps(error));
  }

  /**
   * A refusal's `www-authenticate` names scopes and a resource that sign-in
   * requests show, so it is read only after redaction.
   */
  async redactChallenge(response: Response): Promise<Response> {
    const challenge = response.ok ? null : response.headers.get("www-authenticate");
    if (!challenge) return response;
    const redacted = await this.redactResult(challenge);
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
