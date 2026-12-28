import { standardVaultFieldName, VAULT_LIMITS, vaultItemCategoryToken } from "@opengeni/contracts";
import {
  cutText,
  decodeItemTypeMarker,
  encodeItemTypeMarker,
  isItemTypeMarkerName,
  nameKey,
  providerUsernameHint,
  sameSshKeyDetail,
  sshPublicKeyFromPrivateKey,
  storableText,
  uniqueName,
  VAULT_TYPE_MARKER_FIELD,
} from "@opengeni/vaults";
import {
  type ProviderFieldMeta,
  type ProviderItemMeta,
  type ProviderWriteItem,
  type VaultFieldKind,
  type VaultItemType,
  VaultProviderError,
} from "./contract";
import type { SdkItem, SdkItemCreateParams, SdkItemField, SdkWebsite } from "./sdk";
import type { SdkFileCreateParams } from "./sdk";

/** External field ids that do not name an SDK `fields[]` entry. */
export const NOTES_FIELD_ID = "@notes";
export const DOCUMENT_FIELD_ID = "@document";
export const FILE_FIELD_PREFIX = "@file:";
/** An SSH key field's public key or fingerprint, which 1Password derives itself. */
export const SSH_DETAIL_SEPARATOR = "#";
/** Section used for custom fields that Opengeni adds to 1Password items. */
export const OPENGENI_SECTION_ID = "opengeni";

/**
 * Every 1Password category as an Opengeni type and category. The first entry
 * of a type is its plain form; each pair is unique, so an item reads back as
 * the category it was written as.
 */
const CATEGORY_KINDS: ReadonlyArray<readonly [string, VaultItemType, string | null]> = [
  ["Login", "login", null],
  ["SecureNote", "note", null],
  ["Document", "file", null],
  ["ApiCredentials", "api_key", null],
  ["CreditCard", "card", null],
  ["Identity", "identity", null],
  ["SshKey", "ssh_key", null],
  ["Password", "api_key", "password"],
  ["Server", "api_key", "server"],
  ["Database", "api_key", "database"],
  ["Router", "api_key", "wifi"],
  ["Email", "api_key", "email_account"],
  ["SoftwareLicense", "api_key", "software_license"],
  ["CryptoWallet", "api_key", "crypto_wallet"],
  ["Person", "identity", "person"],
  ["BankAccount", "note", "bank_account"],
  ["DriverLicense", "note", "driver_license"],
  ["MedicalRecord", "note", "medical_record"],
  ["Membership", "note", "membership"],
  ["OutdoorLicense", "note", "outdoor_license"],
  ["Passport", "note", "passport"],
  ["Rewards", "note", "reward_program"],
  ["SocialSecurityNumber", "note", "national_id"],
];

/** The Opengeni type and category of a 1Password category. */
export function itemKindForCategory(category: string): {
  type: VaultItemType;
  category: string | null;
} {
  const known = CATEGORY_KINDS.find(([name]) => name === category);
  if (known) return { type: known[1], category: known[2] };
  // A category this SDK version does not name: generic fields, kept as a note.
  return { type: "note", category: vaultItemCategoryToken(category) };
}

/**
 * The 1Password category an item is stored as, and whether its Opengeni
 * category needs the `opengeni.type` marker field because 1Password has no
 * category for it (for example an `api_key` with category "health_insurance").
 */
export function categoryForItem(
  type: VaultItemType,
  category: string | null | undefined,
): { category: string; marker: string | null } {
  if (type === "passkey") {
    throw new VaultProviderError(
      "provider_unavailable",
      "1Password service accounts cannot store passkeys; keep passkeys in a workspace-hosted vault",
    );
  }
  const exact = CATEGORY_KINDS.find(
    ([, kindType, kindCategory]) => kindType === type && kindCategory === (category ?? null),
  );
  if (exact) return { category: exact[0], marker: null };
  const plain = CATEGORY_KINDS.find(([, kindType]) => kindType === type)!;
  return { category: plain[0], marker: encodeItemTypeMarker({ type, category: category ?? null }) };
}

export function fieldKindForSdkType(fieldType: string): VaultFieldKind | null {
  switch (fieldType) {
    case "Concealed":
    case "CreditCardNumber":
    case "SshKey":
      return "concealed";
    case "Totp":
      return "totp";
    case "Unsupported":
      // Passkeys and other fields the SDK cannot edit; `put` preserves them.
      return null;
    default:
      return "text";
  }
}

function sdkTypeForKind(kind: VaultFieldKind): string {
  if (kind === "text") return "Text";
  if (kind === "totp") return "Totp";
  if (kind === "concealed") return "Concealed";
  throw new VaultProviderError(
    "provider_unavailable",
    "Writing file fields to 1Password from here is not supported yet",
  );
}

export type MappedField =
  | (ProviderFieldMeta & { source: "field"; field: SdkItemField })
  | (ProviderFieldMeta & {
      source: "sshDetail";
      field: SdkItemField;
      part: "publicKey" | "fingerprint";
    })
  | (ProviderFieldMeta & { source: "notes" })
  | (ProviderFieldMeta & {
      source: "file";
      file: { name: string; id: string; size: number };
    });

/** The `opengeni.type` marker field Opengeni added, if the item has one. */
function markerField(item: Pick<SdkItem, "fields">): SdkItemField | undefined {
  return item.fields.find(
    (field) => field.sectionId === OPENGENI_SECTION_ID && isItemTypeMarkerName(field.title),
  );
}

function sshDetails(field: SdkItemField): { publicKey?: string; fingerprint?: string } | null {
  if (field.fieldType !== "SshKey" || field.details?.type !== "SshKey") return null;
  const content = field.details.content as { publicKey?: unknown; fingerprint?: unknown } | null;
  return {
    ...(typeof content?.publicKey === "string" && content.publicKey
      ? { publicKey: content.publicKey }
      : {}),
    ...(typeof content?.fingerprint === "string" && content.fingerprint
      ? { fingerprint: content.fingerprint }
      : {}),
  };
}

function fieldExternalId(field: SdkItemField, duplicateIds: Set<string>): string {
  return duplicateIds.has(field.id) && field.sectionId
    ? `${field.sectionId}.${field.id}`
    : field.id;
}

// Saved references select an item and a field by name (`vault/item/field`).
// The mirror names new fields from this listing, keeps a mirrored field's name
// only while its listed name stays in the same family ("pin", "pin (2)"; since
// migration 2133, before it each name went to the field listed under it), and
// orders items by these names before it numbers new items. Names therefore
// stay exactly what earlier versions listed: U+0080-U+009F are kept here, and
// the mirror turns them into "-" and de-duplicates afterwards. Replacing them
// here first, as the shared `safeSecretName` and `safeFieldName` do, renumbers
// such fields and reorders such items, so a saved reference could read a
// different field or item after a sync, or after a deploy or rollback between
// versions.
// oxlint-disable-next-line no-control-regex
const LISTED_NAME_FORBIDDEN_CHARS = /[/{}#\\\u0000-\u001f\u007f]/g;

function listedName(raw: string, fallback: string): string {
  const max = VAULT_LIMITS.nameMaxChars;
  const listed = (text: string) =>
    cutText(storableText(text.replace(LISTED_NAME_FORBIDDEN_CHARS, "-")).trim(), max);
  let name = listed(raw).trim();
  if (!name) name = listed(fallback) || "item";
  if (/^id:/i.test(name)) name = `id-${name.slice(3)}`;
  return name;
}

function listedFieldName(raw: string, fallback: string): string {
  const name = listedName(raw, fallback);
  return nameKey(name) === "otp" ? "otp-code" : name;
}

/** Deterministic projection of an item's fields; values are never copied out. */
export function mapItemFields(item: SdkItem): MappedField[] {
  const seen = new Set<string>();
  const duplicateIds = new Set<string>();
  for (const field of item.fields) {
    if (seen.has(field.id)) duplicateIds.add(field.id);
    seen.add(field.id);
  }
  const taken = new Set<string>();
  const mapped: MappedField[] = [];
  const marker = markerField(item);
  for (const field of item.fields) {
    if (field === marker) continue;
    const kind = fieldKindForSdkType(field.fieldType);
    if (!kind) continue;
    const externalFieldId = fieldExternalId(field, duplicateIds);
    mapped.push({
      source: "field",
      field,
      externalFieldId,
      name: uniqueName(listedFieldName(field.title, field.id), taken),
      kind,
    });
    // 1Password derives an SSH key's public key and fingerprint; both read as text.
    const details = sshDetails(field);
    for (const part of ["publicKey", "fingerprint"] as const) {
      if (!details?.[part]) continue;
      mapped.push({
        source: "sshDetail",
        field,
        part,
        externalFieldId: `${externalFieldId}${SSH_DETAIL_SEPARATOR}${part}`,
        name: uniqueName(part === "publicKey" ? "public key" : "fingerprint", taken),
        kind: "text",
      });
    }
  }
  if (item.category === "SecureNote" || item.notes) {
    mapped.push({
      source: "notes",
      externalFieldId: NOTES_FIELD_ID,
      name: uniqueName(item.category === "SecureNote" ? "note" : "notes", taken),
      kind: "concealed",
    });
  }
  if (item.document) {
    mapped.push({
      source: "file",
      file: item.document,
      externalFieldId: DOCUMENT_FIELD_ID,
      name: uniqueName("file", taken),
      kind: "file",
    });
  }
  for (const file of item.files ?? []) {
    mapped.push({
      source: "file",
      file: file.attributes,
      externalFieldId: `${FILE_FIELD_PREFIX}${file.attributes.id}`,
      name: uniqueName(listedFieldName(file.attributes.name, file.attributes.id), taken),
      kind: "file",
    });
  }
  return mapped;
}

function isoDate(value: Date | string | undefined | null): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * `archivedAt` comes from the listing's item state: 1Password reports that an
 * item is archived, not when, so its last update time stands in.
 */
export function toProviderItemMeta(item: SdkItem, archived = false): ProviderItemMeta {
  const itemKind = itemKindForCategory(item.category);
  const marker = decodeItemTypeMarker(markerField(item)?.value);
  // The marker only adds what the 1Password category cannot say.
  const typed = marker && marker.type === itemKind.type ? marker : itemKind;
  return {
    externalItemId: item.id,
    name: listedName(item.title, item.id),
    type: typed.type,
    ...(typed.category ? { category: typed.category } : {}),
    username: providerUsernameHint(
      item.fields.find((field) => field.id === "username" && field.fieldType === "Text")?.value,
    ),
    websites: (item.websites ?? []).map((website) => website.url).filter(Boolean),
    fields: mapItemFields(item).map(({ externalFieldId, name, kind }) => ({
      externalFieldId,
      name,
      kind,
    })),
    version: String(item.version),
    updatedAt: isoDate(item.updatedAt),
    ...(archived ? { archivedAt: isoDate(item.updatedAt) ?? new Date().toISOString() } : {}),
  };
}

/** 1Password keeps websites (URL fields) only on these categories. */
const WEBSITE_CATEGORIES = new Set(["Login", "Password", "ApiCredentials"]);

/** Callers send a website back as the mirror stored it, often trimmed. */
const listedUrl = (url: string) => storableText(url).trim();

/**
 * The item's websites after a write. A URL the item already has keeps its
 * label and autofill behavior, each of two equal ones its own.
 */
function toWebsites(
  category: string,
  urls: readonly string[],
  previous: readonly SdkWebsite[] = [],
): SdkWebsite[] {
  // 1Password refuses the whole item otherwise, so say so before sending it.
  if (urls.length && !WEBSITE_CATEGORIES.has(category)) {
    throw new VaultProviderError(
      "provider_unavailable",
      "1Password stores websites only on logins and API keys; save this item without websites, or as a login",
    );
  }
  const left = [...previous];
  const take = (same: (website: SdkWebsite) => boolean) => {
    const index = left.findIndex(same);
    return index < 0 ? undefined : left.splice(index, 1)[0];
  };
  const exact = urls.map((url) => take((website) => website.url === url));
  return urls.map(
    (url, index) =>
      exact[index] ??
      take((website) => listedUrl(website.url) === listedUrl(url)) ?? {
        url,
        label: "website",
        autofillBehavior: "AnywhereOnWebsite",
      },
  );
}

function websitesAfter(item: SdkItem, write: ProviderWriteItem): SdkWebsite[] {
  const listed = (urls: readonly string[]) => JSON.stringify(urls.map(listedUrl).filter(Boolean));
  const same =
    write.unchanged?.websites ||
    listed(write.websites) === listed((item.websites ?? []).map((website) => website.url));
  return same ? item.websites : toWebsites(item.category, write.websites, item.websites);
}

type WriteField = ProviderWriteItem["fields"][number];

/** Whether a write gives a field another name; letter case alone does not count. */
function renamedFrom(field: WriteField, current: string): boolean {
  return Boolean(field.renamed && !field.remove && nameKey(field.name) !== nameKey(current));
}

function cannotRename(current: string): VaultProviderError {
  return new VaultProviderError(
    "provider_conflict",
    `1Password can't rename the field "${current}", so nothing was saved; keep its name, or save it as a new field`,
  );
}

/** Opengeni keeps the item's type in a field of this name, so it lists no other. */
function refuseMarkerName(field: WriteField) {
  if (!isItemTypeMarkerName(field.name)) return;
  throw new VaultProviderError(
    "provider_conflict",
    `"${field.name}" is a name Opengeni uses itself; give the field another name`,
  );
}

/** Built-in 1Password field that a named Opengeni field maps onto, if any. */
function builtInFieldFor(
  category: string,
  field: WriteField,
): { id: string; fieldType: string } | null {
  const key = nameKey(field.name);
  if (category === "Login" && key === "username") return { id: "username", fieldType: "Text" };
  if (category === "Login" && key === "password") return { id: "password", fieldType: "Concealed" };
  if (category === "ApiCredentials" && (key === "value" || key === "credential"))
    return { id: "credential", fieldType: "Concealed" };
  if (category === "ApiCredentials" && key === "username")
    return { id: "username", fieldType: "Text" };
  if (category === "CreditCard") {
    switch (standardVaultFieldName("card", field.name)) {
      case "cardholder name":
        return { id: "cardholder", fieldType: "Text" };
      case "brand":
        return { id: "type", fieldType: "CreditCardType" };
      case "number":
        return { id: "ccnum", fieldType: "CreditCardNumber" };
      case "security code":
        return { id: "cvv", fieldType: "Concealed" };
      default:
        return null;
    }
  }
  if (category === "SshKey" && standardVaultFieldName("ssh_key", field.name) === "private key")
    return { id: "private_key", fieldType: "SshKey" };
  return null;
}

type SshDetailPart = "publicKey" | "fingerprint";

/** 1Password derives an SSH key item's public key and fingerprint from its private key. */
function derivedSshPart(category: string, field: WriteField): SshDetailPart | null {
  if (category !== "SshKey") return null;
  const standard = standardVaultFieldName("ssh_key", field.name);
  if (standard === "public key") return "publicKey";
  return standard === "fingerprint" ? "fingerprint" : null;
}

/** A write of an SSH detail; `target` is set when the item lists that detail. */
interface DerivedSshWrite {
  field: WriteField;
  part: SshDetailPart;
  target?: SdkItemField;
}

/**
 * 1Password has no place for a public key or fingerprint of its own, so
 * writing one succeeds only when the saved private key yields the same.
 * `before` holds each private key as it was read.
 */
function checkDerivedSshWrites(
  writes: readonly DerivedSshWrite[],
  fields: readonly SdkItemField[],
  before: ReadonlyMap<SdkItemField, string> = new Map(),
) {
  for (const { field, part, target } of writes) {
    const key = target ?? fields.find((candidate) => candidate.fieldType === "SshKey");
    const kept = key && key.fieldType === "SshKey" && fields.includes(key) ? key : undefined;
    if (field.remove || (field.value !== undefined && !field.value.trim())) {
      if (!target || !kept) continue;
      throw new VaultProviderError(
        "provider_conflict",
        `1Password works out "${field.name}" from the private key, so it cannot be removed on its own; remove the private key or archive the item`,
      );
    }
    const value = requireValue(field);
    if (kept) {
      // Its listed details belong to the private key as it was read.
      const unchanged = before.get(kept) === kept.value;
      if (unchanged && sameSshKeyDetail(part, value, sshDetails(kept))) continue;
      if (sameSshKeyDetail(part, value, sshPublicKeyFromPrivateKey(kept.value))) continue;
    }
    throw new VaultProviderError(
      "provider_conflict",
      `1Password works out "${field.name}" from the private key and cannot store this one; leave it out, or save it under another name`,
    );
  }
}

/** Sets, replaces or (null) removes the `opengeni.type` marker field. */
function setMarker(
  target: SdkItem | (SdkItemCreateParams & { fields: SdkItemField[] }),
  marker: string | null,
) {
  const existing = markerField(target);
  if (!marker) {
    if (existing) target.fields = target.fields.filter((field) => field !== existing);
    return;
  }
  if (existing) {
    existing.value = marker;
    return;
  }
  ensureOpengeniSection(target);
  target.fields.push({
    id: customFieldId(VAULT_TYPE_MARKER_FIELD, target),
    title: VAULT_TYPE_MARKER_FIELD,
    sectionId: OPENGENI_SECTION_ID,
    fieldType: "Text",
    value: marker,
  });
}

function isNotesField(category: string, field: WriteField): boolean {
  if (field.externalFieldId === NOTES_FIELD_ID) return true;
  const key = nameKey(field.name);
  return category === "SecureNote" ? key === "note" || key === "notes" : key === "notes";
}

function customFieldId(name: string, item: { fields: SdkItemField[] }): string {
  return uniqueFieldId(name, new Set(item.fields.map((field) => field.id)));
}

function uniqueFieldId(name: string, ids: Set<string>): string {
  const slug =
    nameKey(name)
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "") || "field";
  let id = `opengeni_${slug}`.slice(0, 64);
  for (let n = 2; ids.has(id); n += 1) id = `opengeni_${slug}`.slice(0, 60) + `_${n}`;
  ids.add(id);
  return id;
}

function requireFile(field: WriteField): { name: string; bytes: Uint8Array } {
  if (!field.file) {
    throw new VaultProviderError("provider_conflict", `Field "${field.name}" has no file to write`);
  }
  return field.file;
}

function ensureOpengeniSection(target: { sections?: Array<{ id: string; title: string }> }) {
  const sections = (target.sections ??= []);
  if (!sections.some((section) => section.id === OPENGENI_SECTION_ID)) {
    sections.push({ id: OPENGENI_SECTION_ID, title: "" });
  }
}

/** Every field id an item already uses, including its file fields. */
function usedFieldIds(item: Pick<SdkItem, "fields"> & { files?: SdkItem["files"] }): Set<string> {
  return new Set([
    ...item.fields.map((field) => field.id),
    ...(item.files ?? []).map((file) => file.fieldId),
  ]);
}

function requireValue(field: WriteField): string {
  if (field.value === undefined) {
    throw new VaultProviderError(
      "provider_conflict",
      `Field "${field.name}" has no value to write`,
    );
  }
  return field.value;
}

function addField(
  target: SdkItem | (SdkItemCreateParams & { fields: SdkItemField[] }),
  category: string,
  field: WriteField,
) {
  const value = requireValue(field);
  refuseMarkerName(field);
  const builtIn = builtInFieldFor(category, field);
  if (builtIn && !target.fields.some((existing) => existing.id === builtIn.id)) {
    target.fields.push({ id: builtIn.id, title: field.name, fieldType: builtIn.fieldType, value });
    return;
  }
  const sections = (target.sections ??= []);
  if (!sections.some((section) => section.id === OPENGENI_SECTION_ID)) {
    sections.push({ id: OPENGENI_SECTION_ID, title: "" });
  }
  target.fields.push({
    id: customFieldId(field.name, target),
    title: field.name,
    sectionId: OPENGENI_SECTION_ID,
    fieldType: sdkTypeForKind(field.kind),
    value,
  });
}

export function buildCreateParams(
  externalVaultId: string,
  write: ProviderWriteItem,
): SdkItemCreateParams {
  const { category, marker } = categoryForItem(write.type, write.category);
  const params: SdkItemCreateParams & {
    fields: SdkItemField[];
    sections: Array<{ id: string; title: string }>;
  } = {
    category,
    vaultId: externalVaultId,
    title: write.name,
    fields: [],
    sections: [],
    websites: toWebsites(category, write.websites),
  };
  const files: Array<{ field: WriteField; file: { name: string; bytes: Uint8Array } }> = [];
  const derived: DerivedSshWrite[] = [];
  // An item has one place for notes. A secure note given both "note" and
  // "notes" keeps the second as a field of its own.
  const notes = write.fields.filter(
    (field) => !field.remove && field.kind !== "file" && isNotesField(category, field),
  );
  const notesField = notes.find((field) => nameKey(field.name) === "note") ?? notes[0];
  for (const field of write.fields) {
    if (field.remove) continue;
    if (field.kind === "file") {
      const file = requireFile(field);
      // A Document item's first file is its document; any others are file fields.
      if (category === "Document" && !params.document) {
        params.document = { name: file.name, content: file.bytes };
        continue;
      }
      files.push({ field, file });
      continue;
    }
    if (field === notesField) {
      params.notes = requireValue(field);
      continue;
    }
    const part = derivedSshPart(category, field);
    if (part) {
      derived.push({ field, part });
      continue;
    }
    addField(params, category, field);
  }
  checkDerivedSshWrites(derived, params.fields);
  setMarker(params, marker);
  if (files.length > 0) {
    ensureOpengeniSection(params);
    const ids = usedFieldIds({ fields: params.fields });
    // A file field is named by its file name, so it keeps the field's name.
    params.files = files.map(({ field, file }) => ({
      name: field.name,
      content: file.bytes,
      sectionId: OPENGENI_SECTION_ID,
      fieldId: uniqueFieldId(field.name, ids),
    }));
  }
  if (category === "Document" && !params.document) {
    throw new VaultProviderError(
      "provider_conflict",
      "A 1Password Document needs its file; add the file to the item",
    );
  }
  return params;
}

/**
 * The file changes of a write, applied after the item's other fields are
 * saved (the SDK changes files with their own calls, not with `put`).
 */
export type OnePasswordFileChange =
  | { kind: "attach"; file: SdkFileCreateParams }
  | { kind: "delete"; sectionId: string; fieldId: string }
  | { kind: "replaceDocument"; name: string; content: Uint8Array };

/**
 * A write names the field it changes by id. Without one the field is new, so a
 * field already listed under its name is another one: a mirrored field keeps
 * its name when same-named fields come and go (migration 2133).
 */
function nameInUse(name: string): VaultProviderError {
  return new VaultProviderError(
    "provider_conflict",
    `The item already has a field named "${name}"; sync the vault and change that field, or use another name`,
  );
}

function fieldNotFound(field: WriteField): VaultProviderError {
  return new VaultProviderError(
    "provider_not_found",
    `The item no longer has the field "${field.name}"; sync the vault and try again`,
  );
}

/** Plans a write's file changes against the current item, before anything is sent. */
export function planFileChanges(item: SdkItem, write: ProviderWriteItem): OnePasswordFileChange[] {
  const mapped = mapItemFields(item);
  const ids = usedFieldIds(item);
  const attach: OnePasswordFileChange[] = [];
  const remove: OnePasswordFileChange[] = [];
  for (const field of write.fields) {
    const target = field.externalFieldId
      ? mapped.find((candidate) => candidate.externalFieldId === field.externalFieldId)
      : undefined;
    if (field.kind === "file" && target?.source !== "file") {
      if (field.externalFieldId) throw target ? nameInUse(field.name) : fieldNotFound(field);
      if (mapped.some((candidate) => nameKey(candidate.name) === nameKey(field.name)))
        throw nameInUse(field.name);
    }
    if (target && target.source !== "file") continue;
    if (!target) {
      if (field.kind !== "file" || field.remove) continue;
      const file = requireFile(field);
      attach.push({
        kind: "attach",
        file: {
          name: field.name,
          content: file.bytes,
          sectionId: OPENGENI_SECTION_ID,
          fieldId: uniqueFieldId(field.name, ids),
        },
      });
      continue;
    }
    if (target.externalFieldId === DOCUMENT_FIELD_ID) {
      if (renamedFrom(field, target.name)) throw cannotRename(target.name);
      if (field.remove) {
        throw new VaultProviderError(
          "provider_conflict",
          "A 1Password Document keeps its file; replace it, or archive the item",
        );
      }
      const file = requireFile(field);
      attach.push({ kind: "replaceDocument", name: file.name, content: file.bytes });
      continue;
    }
    const stored = (item.files ?? []).find(
      (candidate) => `${FILE_FIELD_PREFIX}${candidate.attributes.id}` === target.externalFieldId,
    );
    if (!stored) {
      throw new VaultProviderError(
        "provider_not_found",
        `The item has no field ${target.externalFieldId}`,
      );
    }
    remove.push({ kind: "delete", sectionId: stored.sectionId, fieldId: stored.fieldId });
    if (field.remove) continue;
    const file = requireFile(field);
    attach.push({
      kind: "attach",
      file: {
        // The mirror's name can be a cleaned or numbered form of the file's own.
        name: field.renamed ? field.name : stored.attributes.name,
        content: file.bytes,
        sectionId: stored.sectionId,
        fieldId: uniqueFieldId(field.name, ids),
      },
    });
  }
  // New files first, so a failed upload never loses the file it replaces.
  return [...attach, ...remove];
}

/**
 * Gives the fields a write renames their new titles, or refuses when the item
 * would then list a name twice: the mirror would number one of them.
 */
function applyRenames(item: SdkItem, listed: readonly MappedField[], write: ProviderWriteItem) {
  const changed = write.fields.filter((field) => field.externalFieldId);
  const targetOf = (field: WriteField) =>
    listed.find((candidate) => candidate.externalFieldId === field.externalFieldId);
  const names = new Set<string>();
  const renamed = changed.flatMap((field) => {
    const target = targetOf(field);
    if (!field.renamed || field.remove || !target) return [];
    if (target.source !== "field" && target.source !== "file") return [];
    if (target.externalFieldId === DOCUMENT_FIELD_ID) return [];
    refuseMarkerName(field);
    if (names.has(nameKey(field.name))) throw nameInUse(field.name);
    names.add(nameKey(field.name));
    return [{ field, target }];
  });
  if (!renamed.length) return;
  const gone = new Set<unknown>(renamed.map(({ target }) => target.externalFieldId));
  for (const field of changed) if (field.remove) gone.add(field.externalFieldId);
  const goneFields = new Set<SdkItemField>();
  for (const candidate of listed)
    if (candidate.source === "field" && gone.has(candidate.externalFieldId))
      goneFields.add(candidate.field);
  const rest = mapItemFields({
    ...item,
    fields: item.fields.filter((field) => !goneFields.has(field)),
    files: (item.files ?? []).filter(
      (file) => !gone.has(`${FILE_FIELD_PREFIX}${file.attributes.id}`),
    ),
    ...(gone.has(NOTES_FIELD_ID) ? { notes: "" } : {}),
  });
  const clash = rest.find((candidate) => names.has(nameKey(candidate.name)));
  if (clash) throw nameInUse(clash.name);
  for (const { field, target } of renamed)
    if (target.source === "field") target.field.title = field.name;
}

/** Whether 1Password kept the title of every field a write renamed. */
export function renamesSaved(before: SdkItem, saved: SdkItem, write: ProviderWriteItem): boolean {
  const listed = mapItemFields(before);
  return write.fields.every((field) => {
    if (!field.renamed || field.remove || !field.externalFieldId) return true;
    const target = listed.find((candidate) => candidate.externalFieldId === field.externalFieldId);
    if (target?.source !== "field") return true;
    return saved.fields.some((candidate) => candidate.title.trim() === field.name.trim());
  });
}

/**
 * Applies a field patch to a freshly read item (get → patch → put). File
 * fields are left to `planFileChanges`; a new file field's section is added
 * here so the file can be attached to it. A field with an id changes that
 * field only, and one without never changes a field that holds a value.
 */
export function applyWrite(item: SdkItem, write: ProviderWriteItem): SdkItem {
  const own = itemKindForCategory(item.category);
  // An item keeps its own category, also one this mapping does not name.
  const storedAs =
    own.type === write.type && own.category === (write.category ?? null)
      ? { category: item.category, marker: null }
      : categoryForItem(write.type, write.category);
  if (storedAs.category !== item.category) {
    throw new VaultProviderError(
      "provider_conflict",
      `1Password cannot change a ${item.category} item into a ${storedAs.category} item; save it as a new item instead`,
    );
  }
  const next: SdkItem = {
    ...item,
    title: write.unchanged?.name ? item.title : write.name,
    fields: item.fields.map((field) => ({ ...field })),
    sections: [...(item.sections ?? [])],
    websites: websitesAfter(item, write),
  };
  setMarker(next, storedAs.marker);
  // Ids are matched against the item as read: removing a field can shorten the
  // id of another one that shared its 1Password id.
  const listed = mapItemFields(next);
  applyRenames(next, listed, write);
  const keysBefore = new Map(
    next.fields
      .filter((field) => field.fieldType === "SshKey")
      .map((field) => [field, field.value] as const),
  );
  const derived: DerivedSshWrite[] = [];
  // Notes this write removes, by the names given for them: a new field
  // of that name goes back into the notes, whatever its kind.
  const removedNotes = new Set(
    write.fields
      .filter((field) => field.externalFieldId === NOTES_FIELD_ID && field.remove)
      .map((field) => nameKey(field.name)),
  );
  for (const field of write.fields) {
    const refillsNotes =
      !field.externalFieldId && field.kind !== "file" && removedNotes.has(nameKey(field.name));
    const target = field.externalFieldId
      ? listed.find((candidate) => candidate.externalFieldId === field.externalFieldId)
      : refillsNotes
        ? undefined
        : mapItemFields(next).find((candidate) => nameKey(candidate.name) === nameKey(field.name));
    // `planFileChanges` refuses a file field that is gone. Notes always exist,
    // empty ones are only not listed.
    const notes = field.externalFieldId
      ? field.externalFieldId === NOTES_FIELD_ID
      : target
        ? target.source === "notes"
        : refillsNotes || isNotesField(next.category, field);
    if (field.externalFieldId && !target && !notes && field.kind !== "file")
      throw fieldNotFound(field);
    // Both are skipped below; a new field of that name would be lost.
    if (
      !field.externalFieldId &&
      ((target?.source === "file" && field.kind !== "file") ||
        (target?.source === "sshDetail" && write.externalItemId))
    )
      throw nameInUse(field.name);
    if (target?.source === "file" || (!target && field.kind === "file")) {
      if (!target && !field.remove) ensureOpengeniSection(next);
      continue;
    }
    if (field.kind === "file") continue;
    // Derived from the private key by 1Password; checked once all fields are applied.
    if (target?.source === "sshDetail") {
      if (renamedFrom(field, target.name)) throw cannotRename(target.name);
      derived.push({ field, part: target.part, target: target.field });
      continue;
    }
    const part = target ? null : derivedSshPart(next.category, field);
    if (part) {
      derived.push({ field, part });
      continue;
    }
    if (!field.externalFieldId && (notes ? next.notes : target)) throw nameInUse(field.name);
    if (notes) {
      const current = target?.name ?? (next.category === "SecureNote" ? "note" : "notes");
      if (renamedFrom(field, current)) throw cannotRename(current);
      next.notes = field.remove ? "" : requireValue(field);
      continue;
    }
    if (field.remove) {
      if (target?.source === "field")
        next.fields = next.fields.filter((candidate) => candidate !== target.field);
      continue;
    }
    if (target?.source === "field") {
      target.field.value = requireValue(field);
      if (field.kind !== target.kind) {
        target.field.fieldType = sdkTypeForKind(field.kind);
      }
      continue;
    }
    addField(next, next.category, field);
  }
  checkDerivedSshWrites(derived, next.fields, keysBefore);
  return next;
}
