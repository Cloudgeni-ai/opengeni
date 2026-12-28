import {
  decodeItemTypeMarker,
  encodeItemTypeMarker,
  isItemTypeMarkerName,
  nameKey,
  parseCardExpiry,
  providerUsernameHint,
  safeFieldName,
  safeSecretName,
  storableText,
  totpUri,
  uniqueName,
  VAULT_TYPE_MARKER_FIELD,
} from "@opengeni/vaults";
import {
  type ProviderItemMeta,
  type ProviderWriteField,
  type ProviderWriteItem,
  type TotpParams,
  VAULT_LIMITS,
  type VaultFieldKind,
  type VaultItemType,
  VaultProviderError,
  parseTotpInput,
} from "./contract";
import { keeperPasskeyMetas } from "./passkeys";
import type { KeeperFile, KeeperRecord } from "./sdk";
import { standardVaultFieldName, vaultItemCategoryToken } from "@opengeni/contracts";

/**
 * External field ids are positional, because Keeper record fields have no
 * ids of their own: `f:<type>` for standard fields, `c:<label or type>` for
 * custom fields, `#n` for repeats, `.<property>` for one part of a
 * structured field (`f:paymentCard.cardNumber`), `@notes` for the record
 * notes and `@file:<fileUid>` for attachments.
 */
export const NOTES_FIELD_ID = "@notes";
export const FILE_FIELD_PREFIX = "@file:";

export interface KeeperFieldEntry {
  type: string;
  label?: string;
  value?: unknown[];
  [key: string]: unknown;
}
export interface KeeperRecordData {
  title?: string;
  type?: string;
  fields?: KeeperFieldEntry[];
  custom?: KeeperFieldEntry[];
  notes?: string;
  [key: string]: unknown;
}

export type MappedSource =
  | {
      kind: "field";
      list: "fields" | "custom";
      index: number;
      /** One property of a structured field's value object. */
      prop?: string;
      /** The month or year of a card's "MM/YYYY" expiration date. */
      part?: "month" | "year";
    }
  | { kind: "notes" }
  | { kind: "file"; file: KeeperFile };

export interface MappedKeeperField {
  externalFieldId: string;
  name: string;
  kind: VaultFieldKind;
  source: MappedSource;
  /** Plain value for text/concealed/totp fields; files are read separately. */
  value: string;
}

const CONCEALED_TYPES = new Set(["password", "secret", "pinCode", "note"]);
const TOTP_TYPES = new Set(["oneTimeCode", "otp"]);
const CONCEALED_COMPLEX = new Set(["paymentCard", "bankAccount", "keyPair", "securityQuestion"]);
const SKIPPED_TYPES = new Set(["fileRef", "passkey", "recordRef", "cardRef", "addressRef"]);
const DATE_TYPES = new Set(["date", "birthDate", "expirationDate"]);
const STANDARD_NAMES: Record<string, string> = {
  login: "username",
  password: "password",
  oneTimeCode: "one-time password",
  otp: "one-time password",
  url: "website",
  email: "email",
  note: "note",
  pinCode: "PIN",
};
/** Labels Keeper's own record types give standard fields, as Opengeni names them. */
const LABEL_NAMES: Record<string, string> = {
  cardholderName: "cardholder name",
  licenseNumber: "license number",
  accountNumber: "account number",
};

/**
 * The parts of Keeper's structured fields, as Opengeni names them. A field
 * whose value is one such object is read and written part by part; other
 * properties keep their own names, and a field with several values stays
 * one JSON value.
 */
const STRUCTURED_PARTS: Record<string, ReadonlyArray<readonly [string, string, boolean]>> = {
  paymentCard: [
    ["cardNumber", "number", true],
    ["cardExpirationDate", "expiration date", false],
    ["cardSecurityCode", "security code", true],
  ],
  keyPair: [
    ["privateKey", "private key", true],
    ["publicKey", "public key", false],
  ],
  name: [
    ["first", "first name", false],
    ["middle", "middle name", false],
    ["last", "last name", false],
  ],
  address: [
    ["street1", "address 1", false],
    ["street2", "address 2", false],
    ["city", "city", false],
    ["state", "state", false],
    ["zip", "postal code", false],
    ["country", "country", false],
  ],
  host: [
    ["hostName", "hostname", false],
    ["port", "port", false],
  ],
  bankAccount: [
    ["accountType", "account type", false],
    ["routingNumber", "routing number", false],
    ["accountNumber", "account number", true],
    ["otherType", "other type", false],
  ],
  phone: [
    ["number", "phone", false],
    ["ext", "phone extension", false],
    ["region", "phone region", false],
    ["type", "phone type", false],
  ],
  securityQuestion: [
    ["question", "security question", false],
    ["answer", "security answer", true],
  ],
};

/**
 * Keeper record types as Opengeni types and categories. Records Opengeni
 * creates use the first record type of their pair that has a template (see
 * `RECORD_TEMPLATES`); any other pair is stored as its type's own record
 * type with the `opengeni.type` marker. A record type this table does not
 * name is a note with its record type as the category.
 */
const RECORD_KINDS: ReadonlyArray<readonly [string, VaultItemType, string | null]> = [
  ["login", "login", null],
  ["encryptedNotes", "note", null],
  ["file", "file", null],
  ["bankCard", "card", null],
  ["contact", "identity", null],
  ["sshKeys", "ssh_key", null],
  ["address", "identity", "address"],
  ["serverCredentials", "api_key", "server"],
  ["databaseCredentials", "api_key", "database"],
  ["softwareLicense", "api_key", "software_license"],
  ["wifiCredentials", "api_key", "wifi"],
  ["pamDatabase", "api_key", "pam_database"],
  ["pamMachine", "api_key", "pam_machine"],
  ["pamDirectory", "api_key", "pam_directory"],
  ["pamUser", "login", "pam_user"],
  ["general", "login", "general"],
  ["bankAccount", "note", "bank_account"],
  ["membership", "note", "membership"],
  ["passport", "note", "passport"],
  ["driverLicense", "note", "driver_license"],
  ["healthInsurance", "note", "health_insurance"],
  ["birthCertificate", "note", "birth_certificate"],
  ["ssnCard", "note", "national_id"],
  ["photo", "file", "photo"],
];

/** The record type each Opengeni type is stored as when no exact pair has a template. */
const BASE_RECORD_TYPES: Partial<Record<VaultItemType, string>> = {
  login: "login",
  note: "encryptedNotes",
  api_key: "encryptedNotes",
  card: "bankCard",
  identity: "contact",
  ssh_key: "sshKeys",
};

/** The standard fields of the record types Opengeni creates, in Keeper's own order. */
const RECORD_TEMPLATES: Record<string, () => KeeperFieldEntry[]> = {
  login: () => [
    { type: "login", value: [] },
    { type: "password", value: [] },
    { type: "url", value: [] },
    { type: "fileRef", value: [] },
    { type: "oneTimeCode", value: [] },
  ],
  encryptedNotes: () => [
    { type: "note", value: [] },
    { type: "date", value: [] },
  ],
  bankCard: () => [
    { type: "paymentCard", value: [] },
    { type: "text", label: "cardholderName", value: [] },
    { type: "pinCode", value: [] },
    { type: "addressRef", value: [] },
  ],
  contact: () => [
    { type: "name", value: [] },
    { type: "text", label: "company", value: [] },
    { type: "email", value: [] },
    { type: "phone", value: [] },
    { type: "addressRef", value: [] },
  ],
  address: () => [{ type: "address", value: [] }],
  sshKeys: () => [
    { type: "login", value: [] },
    { type: "keyPair", value: [] },
    { type: "host", value: [] },
    { type: "password", value: [] },
    { type: "fileRef", value: [] },
  ],
  serverCredentials: () => [
    { type: "host", value: [] },
    { type: "login", value: [] },
    { type: "password", value: [] },
    { type: "fileRef", value: [] },
  ],
  databaseCredentials: () => [
    { type: "text", label: "type", value: [] },
    { type: "host", value: [] },
    { type: "login", value: [] },
    { type: "password", value: [] },
    { type: "fileRef", value: [] },
  ],
};

/** The Opengeni type and category of a Keeper record type. */
export function itemKindForRecordType(type: string | undefined): {
  type: VaultItemType;
  category: string | null;
} {
  const known = RECORD_KINDS.find(([recordType]) => recordType === type);
  if (known) return { type: known[1], category: known[2] };
  return { type: "note", category: type ? vaultItemCategoryToken(type) : null };
}

/**
 * The record type an item is created as, and the `opengeni.type` marker it
 * needs when that record type does not already say its type and category.
 * Null when Keeper cannot hold the type from here.
 */
export function recordTypeForItem(
  type: VaultItemType,
  category: string | null | undefined,
): { recordType: string; marker: string | null } | null {
  const exact = RECORD_KINDS.find(
    ([recordType, kindType, kindCategory]) =>
      kindType === type && kindCategory === (category ?? null) && RECORD_TEMPLATES[recordType],
  );
  if (exact) return { recordType: exact[0], marker: null };
  const base = BASE_RECORD_TYPES[type];
  if (!base) return null;
  return { recordType: base, marker: encodeItemTypeMarker({ type, category: category ?? null }) };
}

/** A marker may say more than the record type, never something else, except a note may hold an API key. */
function markerFits(native: VaultItemType, marked: VaultItemType): boolean {
  return native === marked || (native === "note" && marked === "api_key");
}

function labelOf(entry: KeeperFieldEntry): string {
  return typeof entry.label === "string" && entry.label.trim() ? entry.label : "";
}

function isMarkerEntry(entry: KeeperFieldEntry): boolean {
  return typeof entry.label === "string" && isItemTypeMarkerName(entry.label);
}

function markerOf(data: KeeperRecordData): string | null {
  const entry = (Array.isArray(data.custom) ? data.custom : []).find(isMarkerEntry);
  const value = Array.isArray(entry?.value) ? entry.value[0] : undefined;
  return typeof value === "string" ? value : null;
}

/** The record's Opengeni type and category, its marker included. */
export function itemKindForRecord(data: KeeperRecordData): {
  type: VaultItemType;
  category: string | null;
} {
  const native = itemKindForRecordType(typeof data.type === "string" ? data.type : undefined);
  const marker = decodeItemTypeMarker(markerOf(data));
  return marker && markerFits(native.type, marker.type) ? marker : native;
}

function setMarker(data: KeeperRecordData, marker: string | null): void {
  const custom = (Array.isArray(data.custom) ? data.custom : []).filter(
    (entry) => !isMarkerEntry(entry),
  );
  if (marker) custom.push({ type: "text", label: VAULT_TYPE_MARKER_FIELD, value: [marker] });
  data.custom = custom;
}

interface StructuredPart {
  prop: string;
  name: string;
  concealed: boolean;
  part?: "month" | "year";
  value: string;
}

function plainObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  for (const part of Object.values(record)) {
    if (part !== undefined && part !== null && typeof part !== "string" && typeof part !== "number")
      return null;
  }
  return record;
}

/** Keeper's own "MM/YYYY", also with one part still empty. */
const KEEPER_EXPIRY = /^\s*(\d{0,2})\s*\/\s*(\d{0,4})\s*$/;

function expiryParts(value: string): { month: string; year: string } {
  const own = KEEPER_EXPIRY.exec(value);
  if (own) {
    const year = own[2] ?? "";
    return {
      month: own[1] ? String(Number(own[1])) : "",
      year: year.length === 2 ? `20${year}` : year,
    };
  }
  const parsed = value ? parseCardExpiry(value) : null;
  return parsed ?? { month: "", year: "" };
}

/**
 * The parts of a structured field with at most one value, or null when the
 * field is a scalar or holds several values.
 */
function structuredParts(entry: KeeperFieldEntry): StructuredPart[] | null {
  const known = STRUCTURED_PARTS[entry.type];
  if (!known) return null;
  const values = Array.isArray(entry.value) ? entry.value : [];
  if (values.length > 1) return null;
  const object = values.length === 1 ? plainObject(values[0]) : {};
  if (!object) return null;
  const out: StructuredPart[] = [];
  const text = (prop: string) => {
    const value = object[prop];
    return value === undefined || value === null ? "" : String(value);
  };
  for (const [prop, name, concealed] of known) {
    if (entry.type === "paymentCard" && prop === "cardExpirationDate") {
      const expiry = expiryParts(text(prop));
      out.push({ prop, name: "expiry month", concealed, part: "month", value: expiry.month });
      out.push({ prop, name: "expiry year", concealed, part: "year", value: expiry.year });
      continue;
    }
    out.push({ prop, name, concealed, value: text(prop) });
  }
  for (const prop of Object.keys(object)) {
    if (known.some(([knownProp]) => knownProp === prop)) continue;
    const name = (vaultItemCategoryToken(prop) ?? prop).replace(/_/g, " ");
    out.push({ prop, name, concealed: CONCEALED_COMPLEX.has(entry.type), value: text(prop) });
  }
  return out;
}

function cardExpiry(month: string, year: string): string {
  if (!month && !year) return "";
  return `${month ? month.padStart(2, "0") : ""}/${year}`;
}

function readableExpiry(value: string): boolean {
  return !value.trim() || KEEPER_EXPIRY.test(value) || parseCardExpiry(value) !== null;
}

/**
 * A card's date with its month or year changed. Keeper keeps both in one
 * "MM/YYYY" text, so a part that would not read back is refused, and so is
 * changing one part of a date whose other part cannot be read.
 */
function changedExpiry(
  stored: unknown,
  part: "month" | "year",
  value: string,
  field: { name: string; withOtherPart: boolean },
): string {
  const before = stored === undefined || stored === null ? "" : String(stored);
  if (!readableExpiry(before) && !field.withOtherPart) {
    throw new VaultProviderError(
      "provider_conflict",
      `The card's expiry date in Keeper is not a month and year, so "${field.name}" cannot be changed alone; save the expiry month and year together`,
    );
  }
  const text = value.trim();
  const current = expiryParts(before);
  const digits = /^\d+$/.test(text);
  // The part as stored passes, also one that is no real month or year.
  const possible =
    text === "" ||
    text === current[part] ||
    (digits &&
      (part === "month"
        ? Number(text) >= 1 && Number(text) <= 12
        : text.length === 2 || text.length === 4));
  const next = { ...current, [part]: text };
  const date = cardExpiry(next.month, next.year);
  const wanted = {
    ...current,
    [part]: !digits
      ? text
      : part === "month"
        ? String(Number(text))
        : text.length === 2
          ? `20${text}`
          : text,
  };
  const saved = expiryParts(date);
  if (!possible || saved.month !== wanted.month || saved.year !== wanted.year) {
    throw new VaultProviderError(
      "provider_conflict",
      part === "month"
        ? `Keeper can't store this value as "${field.name}"; give the month as a number from 1 to 12`
        : `Keeper can't store this value as "${field.name}"; give the year as two or four digits`,
    );
  }
  return date;
}

/** Sets one part of a structured field, keeping the others. */
function setStructuredPart(
  entry: KeeperFieldEntry,
  prop: string,
  part: "month" | "year" | undefined,
  value: string,
  field: { name: string; withOtherPart: boolean },
): void {
  const values = Array.isArray(entry.value) ? entry.value : [];
  const object: Record<string, unknown> = { ...(plainObject(values[0]) ?? {}) };
  if (Object.keys(object).length === 0) {
    for (const [knownProp] of STRUCTURED_PARTS[entry.type] ?? []) object[knownProp] = "";
  }
  object[prop] = part ? changedExpiry(object[prop], part, value, field) : value;
  entry.value = [object];
}

function kindFor(entry: KeeperFieldEntry): VaultFieldKind | null {
  if (SKIPPED_TYPES.has(entry.type)) return null;
  if (TOTP_TYPES.has(entry.type)) return "totp";
  if (CONCEALED_TYPES.has(entry.type) || CONCEALED_COMPLEX.has(entry.type)) return "concealed";
  return "text";
}

function valueText(entry: KeeperFieldEntry): string {
  const values = Array.isArray(entry.value) ? entry.value : [];
  if (values.length === 0) return "";
  if (DATE_TYPES.has(entry.type) && typeof values[0] === "number") {
    const date = new Date(values[0]);
    return Number.isNaN(date.getTime()) ? String(values[0]) : date.toISOString();
  }
  if (
    values.length === 1 &&
    (typeof values[0] === "string" ||
      typeof values[0] === "number" ||
      typeof values[0] === "boolean")
  ) {
    return String(values[0]);
  }
  return JSON.stringify(values.length === 1 ? values[0] : values);
}

class Collector {
  readonly fields: MappedKeeperField[] = [];
  private readonly names = new Set<string>();
  private readonly ids = new Map<string, number>();
  /** The next positional id for a base id: the first is the base id itself, then `#2`, `#3`. */
  nextId(baseId: string): string {
    const seen = (this.ids.get(baseId) ?? 0) + 1;
    this.ids.set(baseId, seen);
    return seen === 1 ? baseId : `${baseId}#${seen}`;
  }
  add(baseId: string, rawName: string, kind: VaultFieldKind, source: MappedSource, value: string) {
    this.push(this.nextId(baseId), rawName, kind, source, value);
  }
  push(
    externalFieldId: string,
    rawName: string,
    kind: VaultFieldKind,
    source: MappedSource,
    value: string,
  ) {
    this.fields.push({
      externalFieldId,
      name: uniqueName(safeFieldName(rawName, "field"), this.names),
      kind,
      source,
      value,
    });
  }
}

export interface MappedKeeperRecord {
  meta: ProviderItemMeta;
  fields: MappedKeeperField[];
}

export function recordData(record: KeeperRecord): KeeperRecordData {
  const data = record.data as unknown;
  return data && typeof data === "object" ? (data as KeeperRecordData) : {};
}

export function mapRecord(record: KeeperRecord): MappedKeeperRecord {
  const data = recordData(record);
  const collector = new Collector();
  const websites: string[] = [];
  const itemKind = itemKindForRecord(data);
  // A note record holding an API key shows only the key's own fields.
  const retyped =
    itemKind.type !==
    itemKindForRecordType(typeof data.type === "string" ? data.type : undefined).type;
  const lists: Array<["fields" | "custom", KeeperFieldEntry[]]> = [
    ["fields", Array.isArray(data.fields) ? data.fields : []],
    ["custom", Array.isArray(data.custom) ? data.custom : []],
  ];
  for (const [list, entries] of lists) {
    entries.forEach((entry, index) => {
      if (!entry || typeof entry !== "object" || typeof entry.type !== "string") return;
      if (list === "custom" && isMarkerEntry(entry)) return;
      if (retyped && list === "fields" && valueText(entry) === "") return;
      const kind = kindFor(entry);
      if (!kind) return;
      if (entry.type === "url") {
        for (const url of Array.isArray(entry.value) ? entry.value : []) {
          if (typeof url === "string" && url.trim()) websites.push(url);
        }
      }
      const label = labelOf(entry);
      // The id holds the label; the mirror must be able to store it.
      const baseId =
        list === "fields" ? `f:${entry.type}` : `c:${storableText(label || entry.type)}`;
      const parts = structuredParts(entry);
      if (parts) {
        // A labelled custom field names its parts after itself: "home city".
        const prefix = list === "custom" && label ? `${label} ` : "";
        const entryId = collector.nextId(baseId);
        for (const part of parts) {
          collector.push(
            `${entryId}.${part.prop}${part.part ? `:${part.part}` : ""}`,
            `${prefix}${part.name}`,
            part.concealed ? "concealed" : "text",
            {
              kind: "field",
              list,
              index,
              prop: part.prop,
              ...(part.part ? { part: part.part } : {}),
            },
            part.value,
          );
        }
        return;
      }
      const value = valueText(entry);
      // A one-time code field without a seed has nothing to compute.
      if (kind === "totp" && !value) return;
      const name =
        list === "fields"
          ? LABEL_NAMES[label] || label || STANDARD_NAMES[entry.type] || entry.type
          : label || entry.type;
      collector.add(baseId, name, kind, { kind: "field", list, index }, value);
    });
  }
  if (typeof data.notes === "string" && data.notes) {
    collector.add(NOTES_FIELD_ID, "notes", "concealed", { kind: "notes" }, data.notes);
  }
  for (const file of record.files ?? []) {
    const fileData = (file.data ?? {}) as { title?: unknown; name?: unknown };
    const name =
      (typeof fileData.title === "string" && fileData.title) ||
      (typeof fileData.name === "string" && fileData.name) ||
      "file";
    collector.add(`${FILE_FIELD_PREFIX}${file.fileUid}`, name, "file", { kind: "file", file }, "");
  }
  return {
    meta: {
      externalItemId: record.recordUid,
      name: safeSecretName(typeof data.title === "string" ? data.title : "", record.recordUid),
      type: itemKind.type,
      ...(itemKind.category ? { category: itemKind.category } : {}),
      username: providerUsernameHint(
        collector.fields.find(
          (field) => field.externalFieldId === "f:login" && field.kind === "text",
        )?.value,
      ),
      websites,
      fields: collector.fields.map(({ externalFieldId, name, kind }) => ({
        externalFieldId,
        name,
        kind,
      })),
      version: Number.isFinite(record.revision) ? String(record.revision) : null,
      updatedAt: null,
      passkeys: keeperPasskeyMetas(record),
    },
    fields: collector.fields,
  };
}

/** The record's file size as Keeper reports it, if any. */
export function fileSize(file: KeeperFile): number | null {
  const size = (file.data as { size?: unknown } | undefined)?.size;
  return typeof size === "number" && size >= 0 ? size : null;
}

export function totpParamsFor(value: string): TotpParams | null {
  try {
    return parseTotpInput(value);
  } catch {
    return null;
  }
}

function unavailable(message: string): never {
  throw new VaultProviderError("provider_unavailable", message);
}

function textValue(field: ProviderWriteField): string {
  const value = field.value ?? "";
  if (Buffer.byteLength(value, "utf8") > VAULT_LIMITS.textValueMaxBytes) {
    unavailable(`The value of "${field.name}" is larger than can be stored`);
  }
  return value;
}

function totpValue(field: ProviderWriteField, label: string): string {
  const params = totpParamsFor(textValue(field));
  if (!params) unavailable(`"${field.name}" is not a TOTP seed or otpauth:// URI`);
  return totpUri(params, label);
}

/** Opengeni keeps the record's type in a field of this name, so it lists no other. */
function refuseMarkerName(field: ProviderWriteField): void {
  if (!isItemTypeMarkerName(field.name)) return;
  throw new VaultProviderError(
    "provider_conflict",
    `"${field.name}" is a name Opengeni uses itself; give the field another name`,
  );
}

function customEntry(field: ProviderWriteField, title: string): KeeperFieldEntry {
  refuseMarkerName(field);
  if (field.kind === "file") unavailable("Keeper files cannot be written from here");
  if (field.kind === "totp")
    return { type: "oneTimeCode", label: field.name, value: [totpValue(field, title)] };
  return {
    type: field.kind === "concealed" ? "secret" : "text",
    label: field.name,
    value: [textValue(field)],
  };
}

/** Where a write field goes in a record template. */
interface TemplateSlot {
  entry: number;
  prop?: string;
  part?: "month" | "year";
}

/** The template's standard slots by Opengeni field name (lower-cased). */
function templateSlots(fields: KeeperFieldEntry[]): Map<string, TemplateSlot> {
  const slots = new Map<string, TemplateSlot>();
  fields.forEach((entry, index) => {
    if (SKIPPED_TYPES.has(entry.type)) return;
    const parts = structuredParts(entry);
    if (parts) {
      for (const part of parts) {
        slots.set(nameKey(part.name), {
          entry: index,
          prop: part.prop,
          ...(part.part ? { part: part.part } : {}),
        });
      }
      return;
    }
    const label = typeof entry.label === "string" ? entry.label : "";
    const name = LABEL_NAMES[label] || label || STANDARD_NAMES[entry.type] || entry.type;
    slots.set(nameKey(name), { entry: index });
  });
  return slots;
}

const EXPIRY_NAMES = new Set(["expiry date", "expiration date", "expiry", "expires"]);

/**
 * Record data for a create, as the record type `recordTypeForItem` picks:
 * standard fields fill the template's own slots, everything else becomes a
 * custom field.
 */
export function buildCreateData(item: ProviderWriteItem): KeeperRecordData {
  for (const field of item.fields) {
    if (field.remove) unavailable("A new Keeper record has no fields to remove");
  }
  const target = recordTypeForItem(item.type, item.category);
  if (!target) {
    // Core refuses these first (`createItemTypes`); kept for direct callers.
    unavailable(
      item.type === "passkey"
        ? "Passkeys live only in workspace-hosted vaults"
        : "Keeper file records cannot be created from here",
    );
  }
  const data =
    target.recordType === "login" && item.type === "login"
      ? buildLoginData(item)
      : target.recordType === "encryptedNotes" && item.type === "note"
        ? buildNoteData(item)
        : buildTemplateData(item, target.recordType);
  setMarker(data, target.marker);
  return data;
}

function websiteEntry(url: string): KeeperFieldEntry {
  return { type: "url", label: "website", value: [url] };
}

function buildTemplateData(item: ProviderWriteItem, recordType: string): KeeperRecordData {
  const title = item.name;
  const fields = RECORD_TEMPLATES[recordType]!();
  const slots = templateSlots(fields);
  const filled = new Set<string>();
  const custom: KeeperFieldEntry[] = [];
  for (const field of item.fields) {
    if (field.kind === "file") unavailable("Keeper files cannot be written from here");
    const standard = standardVaultFieldName(item.type, field.name) ?? field.name;
    const key = nameKey(standard);
    if (item.type === "card" && EXPIRY_NAMES.has(key)) {
      const expiry = parseCardExpiry(textValue(field));
      const month = slots.get("expiry month");
      if (expiry && month && !filled.has("expiry month") && !filled.has("expiry year")) {
        const both = { name: field.name, withOtherPart: true };
        setStructuredPart(fields[month.entry]!, month.prop!, "month", expiry.month, both);
        setStructuredPart(fields[month.entry]!, month.prop!, "year", expiry.year, both);
        filled.add("expiry month").add("expiry year");
        continue;
      }
    }
    const slot = slots.get(key);
    if (!slot || filled.has(key)) {
      custom.push(customEntry(field, title));
      continue;
    }
    filled.add(key);
    const entry = fields[slot.entry]!;
    if (slot.prop)
      setStructuredPart(entry, slot.prop, slot.part, textValue(field), {
        name: field.name,
        withOtherPart: true,
      });
    else if (TOTP_TYPES.has(entry.type) || field.kind === "totp")
      entry.value = [totpValue(field, title)];
    else entry.value = [textValue(field)];
  }
  custom.push(...item.websites.filter((url) => url.trim()).map(websiteEntry));
  return { type: recordType, title, notes: "", fields, custom };
}

function buildLoginData(item: ProviderWriteItem): KeeperRecordData {
  const title = item.name;
  let login: string | null = null;
  let password: string | null = null;
  let otp: string | null = null;
  const custom: KeeperFieldEntry[] = [];
  for (const field of item.fields) {
    const key = nameKey(field.name);
    if (field.kind === "text" && key === "username" && login === null) login = textValue(field);
    else if (field.kind === "concealed" && key === "password" && password === null)
      password = textValue(field);
    else if (field.kind === "totp" && otp === null) otp = totpValue(field, title);
    else custom.push(customEntry(field, title));
  }
  const websites = item.websites.filter((url) => url.trim().length > 0);
  // A given field called "website" keeps that name, so the record's own URL
  // field, which has it too, stays out.
  const first = custom.some((entry) => nameKey(labelOf(entry)) === "website")
    ? undefined
    : websites.shift();
  // An empty password would be the item's main value instead of the one given.
  const passwordGiven =
    password !== null || !item.fields.some((field) => field.kind === "concealed");
  return {
    type: "login",
    title,
    notes: "",
    fields: withoutTakenNames(
      [
        { type: "login", value: login === null ? [] : [login] },
        ...(passwordGiven
          ? [{ type: "password", value: password === null ? [] : [password] }]
          : []),
        { type: "url", value: first ? [first] : [] },
        { type: "fileRef", value: [] },
        { type: "oneTimeCode", value: otp === null ? [] : [otp] },
      ],
      custom,
    ),
    custom: [...custom, ...websites.map(websiteEntry)],
  };
}

/**
 * A new record's standard fields without the empty ones whose name a given
 * custom field has: standard fields are listed first, so the given field
 * would get a number behind its name.
 */
function withoutTakenNames(
  fields: KeeperFieldEntry[],
  given: readonly KeeperFieldEntry[],
): KeeperFieldEntry[] {
  const names = new Set(given.map((entry) => nameKey(labelOf(entry))));
  const taken = new Set(
    [...templateSlots(fields)].filter(([name]) => names.has(name)).map(([, slot]) => slot.entry),
  );
  return fields.filter((entry, index) => !taken.has(index) || !!entry.value?.length);
}

function buildNoteData(item: ProviderWriteItem): KeeperRecordData {
  const title = item.name;
  const named = (name: string) =>
    item.fields.find(
      (field) =>
        (field.kind === "text" || field.kind === "concealed") && nameKey(field.name) === name,
    );
  const note = named("note") ?? named("notes");
  const custom = item.fields
    .filter((field) => field !== note)
    .map((field) => customEntry(field, title));
  return {
    type: "encryptedNotes",
    title,
    notes: "",
    fields: withoutTakenNames(
      [
        ...(note || !item.fields.length
          ? [{ type: "note", value: note ? [textValue(note)] : [] }]
          : []),
        { type: "date", value: [] },
      ],
      custom,
    ),
    custom: [...custom, ...item.websites.filter((url) => url.trim()).map(websiteEntry)],
  };
}

function setEntryValue(
  entry: KeeperFieldEntry,
  source: Extract<MappedSource, { kind: "field" }>,
  field: ProviderWriteField,
  title: string,
  withOtherPart: boolean,
) {
  if (field.kind === "file") unavailable("Keeper files cannot be written from here");
  if (source.prop) {
    setStructuredPart(entry, source.prop, source.part, textValue(field), {
      name: field.name,
      withOtherPart,
    });
    return;
  }
  // A custom field takes the kind it is saved with; a built-in one keeps its own.
  const newKind = source.list === "custom" && field.kind !== kindFor(entry);
  if (TOTP_TYPES.has(entry.type) && !newKind) {
    entry.value = [totpValue(field, title)];
    return;
  }
  const current = Array.isArray(entry.value) ? entry.value : [];
  const scalar = current.length <= 1 && (current.length === 0 || typeof current[0] === "string");
  if (!scalar || CONCEALED_COMPLEX.has(entry.type) || DATE_TYPES.has(entry.type)) {
    unavailable(`"${field.name}" is a structured Keeper field; edit it in Keeper`);
  }
  entry.value = [field.kind === "totp" ? totpValue(field, title) : textValue(field)];
  if (!newKind) return;
  // An entry without a label is known by its type, so that becomes its label.
  if (!labelOf(entry)) entry.label = entry.type;
  entry.type =
    field.kind === "totp" ? "oneTimeCode" : field.kind === "concealed" ? "secret" : "text";
}

/** A custom field that is one entry of its own; removing it removes the entry. */
function isWholeCustomEntry(source: MappedSource): boolean {
  return source.kind === "field" && source.list === "custom" && !source.prop;
}

function nameInUse(name: string): VaultProviderError {
  return new VaultProviderError(
    "provider_conflict",
    `The Keeper record already has a field named "${name}"; sync the vault and change that field, or use another name`,
  );
}

/** What a custom entry's id is made from (see `mapRecord`). */
const customBase = (entry: KeeperFieldEntry) => storableText(labelOf(entry) || entry.type);

/**
 * Refuses renames that would give two fields one name, or hand the id of one
 * field to another: Keeper's custom fields are known by label and position.
 * `renamed` maps each renamed entry to its former id base; `removed` holds the
 * entries this write takes out, `added` those it puts in.
 */
function checkRenames(
  record: KeeperRecord,
  renamed: ReadonlyMap<KeeperFieldEntry, string>,
  removed: ReadonlySet<KeeperFieldEntry>,
  added: ReadonlySet<KeeperFieldEntry>,
): void {
  if (!renamed.size) return;
  const data = recordData(record);
  const custom = (data.custom ?? []).filter(
    (entry) =>
      entry &&
      typeof entry.type === "string" &&
      !removed.has(entry) &&
      !isMarkerEntry(entry) &&
      kindFor(entry),
  );
  const others = mapRecord({
    ...record,
    data: { ...data, custom: custom.filter((entry) => !renamed.has(entry)) },
  } as KeeperRecord).fields;
  const names = new Set(others.map((field) => nameKey(field.name)));
  for (const [entry, base] of renamed) {
    const name = entry.label!;
    if (names.has(nameKey(name))) throw nameInUse(name);
    names.add(nameKey(name));
    const index = custom.indexOf(entry);
    const clash = custom.some(
      (other, at) =>
        other !== entry &&
        (customBase(other) === customBase(entry) ||
          (customBase(other) === base && (at > index || renamed.has(other) || added.has(other)))),
    );
    if (clash) {
      throw new VaultProviderError(
        "provider_conflict",
        `Keeper tells fields apart by name, and "${base}" or "${name}" would also be another field's, so nothing was saved; rename one field at a time, or do it in Keeper`,
      );
    }
  }
}

/**
 * Applies a field patch to a fetched record in place. Untouched fields are
 * preserved; custom fields can be removed, standard fields are emptied.
 * A field without an id is new: it fills an empty field of its name, or a
 * standard one that this write removes by its id. It never changes one that
 * keeps its value (that can be another mirrored field), that this write also
 * changes by its id, or that another new field of this write already fills.
 */
export function applyPatch(record: KeeperRecord, item: ProviderWriteItem): void {
  const data = recordData(record);
  data.fields = Array.isArray(data.fields) ? data.fields : [];
  data.custom = Array.isArray(data.custom) ? data.custom : [];
  const title = item.name;
  const marker = markerForPatch(data, item);
  const { fields: mapped, meta } = mapRecord(record);
  const websites = item.websites.filter((url) => url.trim().length > 0);
  // Callers send the list back as the mirror stored it, often trimmed.
  const listed = (url: string) => storableText(url).trim();
  const websitesChanged =
    !item.unchanged?.websites &&
    JSON.stringify(websites.map(listed)) !== JSON.stringify(meta.websites.map(listed));
  const urlsOf = (entry: KeeperFieldEntry) =>
    (Array.isArray(entry?.value) ? entry.value : [])
      .filter((url) => typeof url === "string")
      .map(listed);
  const urlsBefore = new Map(
    [...data.fields, ...data.custom].map((entry) => [entry, urlsOf(entry)]),
  );
  const removals = new Set<KeeperFieldEntry>();
  const added = new Set<KeeperFieldEntry>();
  const renamed = new Map<KeeperFieldEntry, string>();
  const filled = new Set<string>();
  // Per field this write names by its id: whether its last change removes it.
  const changedById = new Map<string, boolean>();
  // The mirror can know a removed field by another number than this read.
  const removedAs = new Map<string, string>();
  for (const field of item.fields) {
    if (!field.externalFieldId) continue;
    changedById.set(field.externalFieldId, field.remove === true);
    if (field.remove) removedAs.set(nameKey(field.name), field.externalFieldId);
  }
  // New fields go last, when the ones this write removes are empty.
  const changes = [
    ...item.fields.filter((field) => field.externalFieldId),
    ...item.fields.filter((field) => !field.externalFieldId),
  ];
  for (const field of changes) {
    const standard = standardVaultFieldName(item.type, field.name);
    const reused = field.externalFieldId ? undefined : removedAs.get(nameKey(field.name));
    // A removed standard field or notes keep their place, so a new field with
    // the name the mirror gave them goes back there.
    const refilled =
      reused === undefined || changedById.get(reused) !== true
        ? undefined
        : mapped.find(
            (candidate) =>
              candidate.externalFieldId === reused && !isWholeCustomEntry(candidate.source),
          );
    const target = field.externalFieldId
      ? mapped.find((candidate) => candidate.externalFieldId === field.externalFieldId)
      : (refilled ??
        mapped.find((candidate) => nameKey(candidate.name) === nameKey(field.name)) ??
        (standard
          ? mapped.find((candidate) => nameKey(candidate.name) === nameKey(standard))
          : undefined));
    if (field.externalFieldId && !target) {
      throw new VaultProviderError(
        "provider_not_found",
        `The Keeper record has no field ${field.externalFieldId}`,
      );
    }
    if (reused !== undefined && reused !== target?.externalFieldId) {
      throw new VaultProviderError(
        "provider_conflict",
        `"${field.name}" is removed in the same save; save the removal first, then add the new field`,
      );
    }
    if (!target) {
      if (field.remove) continue;
      const entry = customEntry(field, title);
      added.add(entry);
      data.custom.push(entry);
      continue;
    }
    const source = target.source;
    if (source.kind === "file") unavailable("Keeper files cannot be changed from here");
    // Removing a custom field takes its whole entry, so nothing can go in it.
    const emptied = changedById.get(target.externalFieldId) === true && !isWholeCustomEntry(source);
    if (
      !field.externalFieldId &&
      !emptied &&
      (target.value !== "" || changedById.has(target.externalFieldId))
    ) {
      throw nameInUse(target.name);
    }
    if (!field.externalFieldId && !field.remove) {
      if (filled.has(target.externalFieldId)) {
        throw new VaultProviderError(
          "provider_conflict",
          `Two new fields would both be saved as the Keeper field "${target.name}"; give one of them another name`,
        );
      }
      filled.add(target.externalFieldId);
    }
    const rename = field.externalFieldId !== undefined && field.renamed && !field.remove;
    if (rename && !isWholeCustomEntry(source) && nameKey(field.name) !== nameKey(target.name)) {
      throw new VaultProviderError(
        "provider_conflict",
        `Keeper can't rename the field "${target.name}", so nothing was saved; keep its name, or save it as a new field`,
      );
    }
    if (source.kind === "notes") {
      data.notes = field.remove ? "" : textValue(field);
      continue;
    }
    const entry = data[source.list]![source.index]!;
    // The card's month and year share one text; this write may set both.
    const otherPart = source.part === "month" ? "year" : "month";
    const other = mapped.find(
      ({ source: at }) =>
        at.kind === "field" &&
        at.part === otherPart &&
        at.list === source.list &&
        at.index === source.index,
    );
    const withOtherPart =
      other !== undefined &&
      item.fields.some((change) =>
        change.externalFieldId
          ? change.externalFieldId === other.externalFieldId
          : nameKey(change.name) === nameKey(other.name),
      );
    if (field.remove) {
      if (source.prop)
        setStructuredPart(entry, source.prop, source.part, "", { name: field.name, withOtherPart });
      else if (source.list === "custom") removals.add(entry);
      else entry.value = [];
      continue;
    }
    setEntryValue(entry, source, field, title, withOtherPart);
    if (rename && isWholeCustomEntry(source)) {
      refuseMarkerName(field);
      if (!renamed.has(entry)) renamed.set(entry, customBase(entry));
      entry.label = field.name;
    }
  }
  checkRenames(record, renamed, removals, added);
  data.custom = data.custom.filter((entry) => !removals.has(entry));
  setMarker(data, marker);
  if (!item.unchanged?.name) data.title = title;
  // An unchanged list leaves the website fields as this write set them.
  if (websitesChanged) {
    const before = meta.websites.map(listed);
    writeWebsites(data, websites, {
      listed,
      urlsOf,
      before,
      gaveField: (entry, url) => renamed.has(entry) || !(urlsBefore.get(entry) ?? []).includes(url),
    });
    const after = JSON.stringify(mapRecord(record).meta.websites.map(listed));
    const wanted = websites.map(listed);
    const reordered = JSON.stringify([...wanted].sort()) === JSON.stringify([...before].sort());
    if (after === JSON.stringify(before) || (reordered && after !== JSON.stringify(wanted))) {
      throw new VaultProviderError(
        "provider_conflict",
        "Keeper lists websites in the order of the record's fields, so this order can't be saved and nothing was saved; leave the websites as they were",
      );
    }
  }
}

/**
 * Stores a changed website list. Keeper has no list of its own: every URL
 * field of a record is one of its websites. The list is written to the
 * record's own URL field and to custom ones called "website"; a URL field with
 * another name is the user's, so it counts as listed and is never rewritten.
 */
function writeWebsites(
  data: KeeperRecordData,
  websites: readonly string[],
  how: {
    listed: (url: string) => string;
    urlsOf: (entry: KeeperFieldEntry) => string[];
    before: readonly string[];
    /** Whether this write itself put the URL in that field. */
    gaveField: (entry: KeeperFieldEntry, url: string) => boolean;
  },
): void {
  const { listed, urlsOf, before, gaveField } = how;
  const custom = data.custom ?? [];
  const count = (urls: readonly string[], url: string) =>
    urls.filter((other) => other === url).length;
  const wanted = websites.map(listed);
  const standard = (data.fields ?? []).find((entry) => entry?.type === "url");
  const isWebsite = (entry: KeeperFieldEntry) => entry?.type === "url" && entry.label === "website";
  const own = [...(standard ? [standard] : []), ...custom.filter(isWebsite)];
  // The new list replaces these fields, so it must hold a value this write
  // gave one of them.
  const given = own.flatMap((entry) => urlsOf(entry).filter((url) => url && gaveField(entry, url)));
  if (given.some((url) => !wanted.includes(url))) {
    throw new VaultProviderError(
      "provider_conflict",
      "The save changes both the item's websites and a website field; change only one of them",
    );
  }
  const others = [...(data.fields ?? []), ...custom].filter(
    (entry) => entry?.type === "url" && !own.includes(entry),
  );
  const elsewhere = others.flatMap(urlsOf);
  for (const entry of others) {
    for (const url of urlsOf(entry)) {
      const kept = count(wanted, url);
      if (!url || count(elsewhere, url) <= kept || count(before, url) <= kept) continue;
      const name = safeFieldName(
        labelOf(entry) || (custom.includes(entry) ? entry.type : "website"),
        "field",
      );
      throw new VaultProviderError(
        "provider_conflict",
        `A website this save leaves out is the value of the Keeper field "${name}", so nothing was saved; change or remove that field instead`,
      );
    }
  }
  const left = new Map(
    [...new Set(wanted)].map((url) => [
      url,
      Math.max(
        count(wanted, url) - count(elsewhere, url),
        Math.min(count(wanted, url), count(given, url)),
      ),
    ]),
  );
  const urls = websites.filter((url) => {
    const copies = left.get(listed(url))!;
    left.set(listed(url), copies - 1);
    return copies > 0;
  });
  // A field that already holds its URL stays exactly as it is.
  const holds = (entry: KeeperFieldEntry, url: string) =>
    entry.value?.length === 1 && urlsOf(entry)[0] === listed(url);
  if (standard) {
    const first = urls.shift();
    if (first === undefined) {
      if (urlsOf(standard).some(Boolean)) standard.value = [];
    } else if (!holds(standard, first)) standard.value = [first];
  }
  const reusable = custom.filter(isWebsite);
  data.custom = [
    ...custom.filter((entry) => !isWebsite(entry)),
    ...urls.map((url) => {
      const index = reusable.findIndex((entry) => holds(entry, url));
      return index < 0 ? websiteEntry(url) : reusable.splice(index, 1)[0]!;
    }),
  ];
}

/**
 * The marker a patched record keeps. A record keeps its record type: a write
 * that needs another one is refused, so nothing is silently re-typed.
 */
function markerForPatch(data: KeeperRecordData, item: ProviderWriteItem): string | null {
  const own = itemKindForRecord(data);
  if (own.type === item.type && own.category === (item.category ?? null)) return markerOf(data);
  const native = itemKindForRecordType(typeof data.type === "string" ? data.type : undefined);
  if (native.type === item.type && native.category === (item.category ?? null)) return null;
  const target = recordTypeForItem(item.type, item.category);
  if (!target || target.recordType !== data.type) {
    throw new VaultProviderError(
      "provider_conflict",
      `Keeper cannot change a ${String(data.type)} record into ${target ? `a ${target.recordType} record` : `a ${item.type} item`}; save it as a new item instead`,
    );
  }
  return target.marker;
}
