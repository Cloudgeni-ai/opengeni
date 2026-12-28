import { createHash } from "node:crypto";

declare const conversationProviderNamespaceBrand: unique symbol;
declare const conversationProviderOpaqueValueBrand: unique symbol;
declare const conversationEventIdentityBrand: unique symbol;
declare const conversationRouteIdentityBrand: unique symbol;
declare const conversationActorIdentityBrand: unique symbol;

export const CONVERSATION_INTEGRATION_SCHEMA_VERSION = 1 as const;
export const CONVERSATION_PROVIDER_NAMESPACE_MAX_UTF8_BYTES = 128;
export const CONVERSATION_PROVIDER_OPAQUE_ID_MAX_UTF8_BYTES = 512;
export const CONVERSATION_TEXT_MAX_UTF8_BYTES = 32 * 1024;
export const CONVERSATION_ATTACHMENT_MAX_COUNT = 16;
export const CONVERSATION_ATTACHMENT_NAME_MAX_UTF8_BYTES = 1024;
export const CONVERSATION_ATTACHMENT_MEDIA_TYPE_MAX_UTF8_BYTES = 128;
const PROVIDER_NAMESPACE_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/u;
const MEDIA_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu;
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;
const ABSOLUTE_URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const textEncoder = new TextEncoder();

export type ConversationProviderNamespace = string & {
  readonly [conversationProviderNamespaceBrand]: true;
};

export type ConversationProviderOpaqueValue = string & {
  readonly [conversationProviderOpaqueValueBrand]: true;
};

export type ConversationProviderOpaqueIdKind =
  | "installation"
  | "actor"
  | "conversation"
  | "thread"
  | "event"
  | "message"
  | "attachment"
  | "receipt";

export type ConversationProviderOpaqueId<
  TKind extends ConversationProviderOpaqueIdKind = ConversationProviderOpaqueIdKind,
> = Readonly<{
  provider: ConversationProviderNamespace;
  kind: TKind;
  value: ConversationProviderOpaqueValue;
}>;

export type ConversationInstallationIdentity = ConversationProviderOpaqueId<"installation">;
export type ConversationEventIdentity = `ciev1_${string}` & {
  readonly [conversationEventIdentityBrand]: true;
};
export type ConversationRouteIdentity = `cirt1_${string}` & {
  readonly [conversationRouteIdentityBrand]: true;
};
export type ConversationActorIdentity = `ciac1_${string}` & {
  readonly [conversationActorIdentityBrand]: true;
};
export type ConversationActorKind = "human" | "bot" | "system";

export type ConversationActorInput = Readonly<{
  providerActorId: string;
  kind: ConversationActorKind;
}>;

export type ConversationActor = Readonly<{
  installation: ConversationInstallationIdentity;
  providerActorId: ConversationProviderOpaqueId<"actor">;
  kind: ConversationActorKind;
  identity: ConversationActorIdentity;
}>;

export type ConversationRoute = Readonly<{
  installation: ConversationInstallationIdentity;
  providerConversationId: ConversationProviderOpaqueId<"conversation">;
  providerThreadId: ConversationProviderOpaqueId<"thread"> | null;
  identity: ConversationRouteIdentity;
}>;

export type ConversationRouteInput = Readonly<{
  providerConversationId: string;
  providerThreadId?: string | null;
}>;

export type ConversationStartSignal = Readonly<{ kind: "start" }>;
export type ConversationContinueSignal = Readonly<{ kind: "continue" }>;
export type ConversationControlSignal = Readonly<{
  kind: "control";
  control: "stop" | "resume";
}>;
export type ConversationSignal =
  | ConversationStartSignal
  | ConversationContinueSignal
  | ConversationControlSignal;

export type ConversationAttachmentReference = Readonly<{
  providerAttachmentId: ConversationProviderOpaqueId<"attachment">;
  fileName: string | null;
  mediaType: string | null;
  byteSize: number | null;
  contentSha256: string | null;
}>;

export type ConversationAttachmentReferenceInput = Readonly<{
  providerAttachmentId: string;
  fileName?: string | null;
  mediaType?: string | null;
  byteSize?: number | null;
  contentSha256?: string | null;
}>;

export type ConversationInboundEnvelope = Readonly<{
  schemaVersion: typeof CONVERSATION_INTEGRATION_SCHEMA_VERSION;
  installation: ConversationInstallationIdentity;
  actor: ConversationActor;
  route: ConversationRoute;
  providerEventId: ConversationProviderOpaqueId<"event">;
  providerMessageId: ConversationProviderOpaqueId<"message">;
  eventIdentity: ConversationEventIdentity;
  occurredAt: string;
  signal: ConversationSignal;
  text: string;
  attachments: readonly ConversationAttachmentReference[];
}>;

export type ConversationInboundEnvelopeInput = Readonly<{
  provider: string;
  installationId: string;
  actor: ConversationActorInput;
  route: ConversationRouteInput;
  providerEventId: string;
  providerMessageId: string;
  occurredAt: string;
  signal: ConversationSignal;
  text: string;
  attachments?: readonly ConversationAttachmentReferenceInput[];
}>;

export function normalizeConversationInboundEnvelope(
  input: ConversationInboundEnvelopeInput,
): ConversationInboundEnvelope {
  assertExactObject(input, "inbound envelope", [
    "provider",
    "installationId",
    "actor",
    "route",
    "providerEventId",
    "providerMessageId",
    "occurredAt",
    "signal",
    "text",
    "attachments",
  ]);
  const provider = normalizeConversationProviderNamespace(input.provider);
  const installation = normalizeConversationInstallationIdentity({
    provider,
    providerInstallationId: input.installationId,
  });
  const actor = normalizeConversationActor(installation, input.actor);
  const route = normalizeConversationRoute(installation, input.route);
  const providerEventId = providerOpaqueId(provider, "event", input.providerEventId);
  const providerMessageId = providerOpaqueId(provider, "message", input.providerMessageId);
  const occurredAt = canonicalTimestamp(input.occurredAt, "inbound occurredAt");
  const signal = normalizeSignal(input.signal);
  const text = boundedExactText(input.text, "inbound text", true);
  const rawAttachments = input.attachments ?? [];
  if (!Array.isArray(rawAttachments)) throw new TypeError("inbound attachments must be an array");
  if (rawAttachments.length > CONVERSATION_ATTACHMENT_MAX_COUNT) {
    throw new RangeError(
      `inbound attachments must contain at most ${CONVERSATION_ATTACHMENT_MAX_COUNT} entries`,
    );
  }
  const attachments = Object.freeze(
    rawAttachments.map((attachment) => normalizeAttachment(provider, attachment)),
  );
  if ((signal.kind === "start" || signal.kind === "continue") && !text && !attachments.length) {
    throw new TypeError("start and continue signals require text or an attachment reference");
  }
  return Object.freeze({
    schemaVersion: CONVERSATION_INTEGRATION_SCHEMA_VERSION,
    installation,
    actor,
    route,
    providerEventId,
    providerMessageId,
    eventIdentity: deriveConversationEventIdentity(installation, providerEventId),
    occurredAt,
    signal,
    text,
    attachments,
  });
}

export function normalizeConversationProviderNamespace(
  value: string,
): ConversationProviderNamespace {
  return providerNamespace(value);
}

export function normalizeConversationInstallationIdentity(input: {
  provider: string | ConversationProviderNamespace;
  providerInstallationId: string;
}): ConversationInstallationIdentity {
  assertExactObject(input, "installation identity", ["provider", "providerInstallationId"]);
  return providerOpaqueId(
    providerNamespace(input.provider),
    "installation",
    input.providerInstallationId,
  );
}

export function normalizeConversationActor(
  installation: ConversationInstallationIdentity,
  input: ConversationActorInput,
): ConversationActor {
  assertConversationInstallationIdentity(installation);
  assertExactObject(input, "inbound actor", ["providerActorId", "kind"]);
  if (input.kind !== "human" && input.kind !== "bot" && input.kind !== "system") {
    throw new TypeError("inbound actor kind is unsupported");
  }
  const providerActorId = providerOpaqueId(installation.provider, "actor", input.providerActorId);
  return Object.freeze({
    installation,
    providerActorId,
    kind: input.kind,
    identity: deriveConversationActorIdentity(installation, providerActorId),
  });
}

export function normalizeConversationRoute(
  installation: ConversationInstallationIdentity,
  input: ConversationRouteInput,
): ConversationRoute {
  assertConversationInstallationIdentity(installation);
  assertExactObject(input, "inbound route", ["providerConversationId", "providerThreadId"]);
  const providerConversationId = providerOpaqueId(
    installation.provider,
    "conversation",
    input.providerConversationId,
  );
  const providerThreadId =
    input.providerThreadId === undefined || input.providerThreadId === null
      ? null
      : providerOpaqueId(installation.provider, "thread", input.providerThreadId);
  const identity = deriveConversationRouteIdentity(
    installation,
    providerConversationId,
    providerThreadId,
  );
  return Object.freeze({ installation, providerConversationId, providerThreadId, identity });
}

function normalizeSignal(input: unknown): ConversationSignal {
  assertExactObject(input, "conversation signal", ["kind", "control"]);
  if (input.kind === "start" || input.kind === "continue") {
    assertExactObject(input, "conversation signal", ["kind"]);
    return Object.freeze({ kind: input.kind });
  }
  if (input.kind === "control") {
    assertExactObject(input, "conversation control signal", ["kind", "control"]);
    if (input.control !== "stop" && input.control !== "resume") {
      throw new TypeError("conversation control signal is unsupported");
    }
    return Object.freeze({ kind: "control", control: input.control });
  }
  throw new TypeError("conversation signal is unsupported");
}

function normalizeAttachment(
  provider: ConversationProviderNamespace,
  input: ConversationAttachmentReferenceInput,
): ConversationAttachmentReference {
  assertExactObject(input, "attachment reference", [
    "providerAttachmentId",
    "fileName",
    "mediaType",
    "byteSize",
    "contentSha256",
  ]);
  if (
    ABSOLUTE_URL_PATTERN.test(input.providerAttachmentId) ||
    input.providerAttachmentId.startsWith("//")
  ) {
    throw new TypeError("attachment references cannot contain provider URLs");
  }
  const providerAttachmentId = providerOpaqueId(provider, "attachment", input.providerAttachmentId);
  const fileName = nullableBoundedString(
    input.fileName,
    "attachment fileName",
    CONVERSATION_ATTACHMENT_NAME_MAX_UTF8_BYTES,
  );
  if (fileName?.includes("/") || fileName?.includes("\\")) {
    throw new TypeError("attachment fileName must not contain a path");
  }
  const mediaType = nullableBoundedString(
    input.mediaType,
    "attachment mediaType",
    CONVERSATION_ATTACHMENT_MEDIA_TYPE_MAX_UTF8_BYTES,
  );
  if (mediaType !== null && !MEDIA_TYPE_PATTERN.test(mediaType)) {
    throw new TypeError("attachment mediaType is invalid");
  }
  const byteSize = input.byteSize ?? null;
  if (byteSize !== null && (!Number.isSafeInteger(byteSize) || byteSize < 0)) {
    throw new RangeError("attachment byteSize must be a non-negative safe integer or null");
  }
  const contentSha256 = input.contentSha256 ?? null;
  if (contentSha256 !== null && !SHA256_PATTERN.test(contentSha256)) {
    throw new TypeError("attachment contentSha256 must be 64 lowercase hexadecimal characters");
  }
  return Object.freeze({
    providerAttachmentId,
    fileName,
    mediaType,
    byteSize,
    contentSha256,
  });
}

function providerNamespace(value: string): ConversationProviderNamespace {
  const bounded = boundedOpaqueString(
    value,
    "provider namespace",
    CONVERSATION_PROVIDER_NAMESPACE_MAX_UTF8_BYTES,
  );
  if (!PROVIDER_NAMESPACE_PATTERN.test(bounded)) {
    throw new TypeError("provider namespace must be canonical lowercase segments");
  }
  return bounded as ConversationProviderNamespace;
}

function providerOpaqueId<TKind extends ConversationProviderOpaqueIdKind>(
  provider: ConversationProviderNamespace,
  kind: TKind,
  value: string,
): ConversationProviderOpaqueId<TKind> {
  return Object.freeze({
    provider,
    kind,
    value: boundedOpaqueString(
      value,
      `provider ${kind} id`,
      CONVERSATION_PROVIDER_OPAQUE_ID_MAX_UTF8_BYTES,
    ) as ConversationProviderOpaqueValue,
  });
}

function deriveConversationEventIdentity(
  installation: ConversationInstallationIdentity,
  providerEventId: ConversationProviderOpaqueId<"event">,
): ConversationEventIdentity {
  return `ciev1_${hashParts("opengeni:conversation-event:v1", [
    installation.provider,
    installation.value,
    providerEventId.value,
  ])}` as ConversationEventIdentity;
}

function deriveConversationRouteIdentity(
  installation: ConversationInstallationIdentity,
  conversationId: ConversationProviderOpaqueId<"conversation">,
  threadId: ConversationProviderOpaqueId<"thread"> | null,
): ConversationRouteIdentity {
  return `cirt1_${hashParts("opengeni:conversation-route:v1", [
    installation.provider,
    installation.value,
    conversationId.value,
    threadId?.value ?? null,
  ])}` as ConversationRouteIdentity;
}

function deriveConversationActorIdentity(
  installation: ConversationInstallationIdentity,
  actorId: ConversationProviderOpaqueId<"actor">,
): ConversationActorIdentity {
  return `ciac1_${hashParts("opengeni:conversation-actor:v1", [
    installation.provider,
    installation.value,
    actorId.value,
  ])}` as ConversationActorIdentity;
}

function hashParts(domain: string, parts: readonly (string | null)[]): string {
  const hash = createHash("sha256");
  hash.update(domain, "utf8").update("\0", "utf8");
  for (const part of parts) {
    if (part === null) {
      hash.update("n:", "utf8");
      continue;
    }
    const bytes = textEncoder.encode(part);
    hash.update(`s:${bytes.byteLength}:`, "utf8").update(bytes);
  }
  return hash.digest("hex");
}

function assertConversationInstallationIdentity(
  value: unknown,
): asserts value is ConversationInstallationIdentity {
  assertProviderOpaqueId(value, "installation");
}

function assertProviderOpaqueId<TKind extends ConversationProviderOpaqueIdKind>(
  value: unknown,
  kind: TKind,
): asserts value is ConversationProviderOpaqueId<TKind> {
  assertExactObject(value, `provider ${kind} id`, ["provider", "kind", "value"]);
  providerNamespace(value.provider as string);
  if (value.kind !== kind) throw new TypeError(`provider id must have kind ${kind}`);
  boundedOpaqueString(
    value.value,
    `provider ${kind} id`,
    CONVERSATION_PROVIDER_OPAQUE_ID_MAX_UTF8_BYTES,
  );
}

function boundedExactText(value: unknown, label: string, allowEmpty: boolean): string {
  return boundedString(value, label, allowEmpty ? 0 : 1, CONVERSATION_TEXT_MAX_UTF8_BYTES, true);
}

function boundedOpaqueString(value: unknown, label: string, maxBytes: number): string {
  const result = boundedString(value, label, 1, maxBytes, false);
  if (result !== result.trim())
    throw new TypeError(`${label} must not have surrounding whitespace`);
  return result;
}

function nullableBoundedString(value: unknown, label: string, maxBytes: number): string | null {
  if (value === undefined || value === null) return null;
  return boundedString(value, label, 1, maxBytes, false);
}

function boundedString(
  value: unknown,
  label: string,
  minBytes: number,
  maxBytes: number,
  allowNewlines: boolean,
): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be a string`);
  if (!isWellFormedUnicode(value)) throw new TypeError(`${label} must be well-formed Unicode`);
  if (value.includes("\0")) throw new TypeError(`${label} must not contain NUL`);
  if (!allowNewlines && /[\u0001-\u001f\u007f]/u.test(value)) {
    throw new TypeError(`${label} must not contain control characters`);
  }
  const byteLength = textEncoder.encode(value).byteLength;
  if (byteLength < minBytes || byteLength > maxBytes) {
    throw new RangeError(`${label} must contain ${minBytes}-${maxBytes} UTF-8 bytes`);
  }
  return value;
}

function isWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function canonicalTimestamp(value: unknown, label: string): string {
  const timestamp = boundedString(value, label, 20, 32, false);
  const milliseconds = Date.parse(timestamp);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== timestamp) {
    throw new TypeError(`${label} must be a canonical UTC timestamp`);
  }
  return timestamp;
}

function assertExactObject(
  value: unknown,
  label: string,
  allowedKeys: readonly string[],
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object`);
  }
  const allowed = new Set(allowedKeys);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      throw new TypeError(`${label} contains an unsupported field`);
    }
  }
}
