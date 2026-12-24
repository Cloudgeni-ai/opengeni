import {
  isValidSecretName,
  isValidTotpInput,
  VAULT_DEFAULT_PRIMARY_FIELD,
  VAULT_ITEM_CATEGORIES,
  VAULT_ITEM_TYPE_FIELDS,
  VAULT_LIMITS,
  type GeneratePasswordSpecInput,
} from "@opengeni/contracts";
import {
  vaultErrorCode,
  type CreateVaultItemRequest,
  type UpdateVaultItemRequest,
  type VaultFieldInput,
  type VaultFieldKind,
  type VaultItem,
  type VaultItemType,
  type VaultSummary,
} from "@opengeni/react";
import { KeyRoundIcon, PlusIcon, Trash2Icon, UploadIcon } from "lucide-react";
import { useId, useMemo, useRef, useState, type ReactNode } from "react";

import { Button } from "@opengeni/react/ui/button";
import { Field, FieldStack, TextArea, TextInput } from "@opengeni/react/ui/field";
import { FlushFormPage } from "@opengeni/react/ui/flush-form-page";
import { SecretInput } from "@/components/ui/secret-field";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { SelectMenu } from "@opengeni/react/ui/select-menu";
import { Switch } from "@opengeni/react/ui/switch";
import { cn } from "@opengeni/react/app/lib/utils";

import { fieldLabel } from "./item-page";
import { PasswordGeneratorPopover } from "./password-generator-popover";
import { HIT_AREA } from "./secret-actions";
import { formatTotpCode, TotpRing, useTotp } from "./totp-code";
import {
  itemCategoryLabel,
  itemTypeNoun,
  vaultErrorText,
} from "@opengeni/react/app/components/secrets/vault-model";
import { creatableTypes, sourceHome, vaultOperations } from "./vault-providers";
import { ItemTypeGlyph } from "./vault-parts";

/* ----------------------------------------------------------------------------
   New item and Edit item (S4): a form page. Concealed values are never
   prefilled; leaving one empty keeps the saved value.
   -------------------------------------------------------------------------- */

type CreatableType = Exclude<VaultItemType, "passkey">;

type Draft = {
  key: string;
  fieldId?: string;
  name: string;
  kind: VaultFieldKind;
  /** Built-in fields have a fixed name. */
  custom: boolean;
  value: string;
  generate?: GeneratePasswordSpecInput;
  /** An SSH key's private key: make a new key pair on save. */
  generateKey?: boolean;
  /**
   * An SSH key's public key or fingerprint on a saved item: Opengeni keeps
   * them in step with the private key, so they are shown, not edited.
   */
  derived?: boolean;
  file?: { name: string; base64: string; size: number };
  removed?: boolean;
  existing: boolean;
  /** Bumped to remount a SecretInput revealed (after Generate). */
  revealNonce?: number;
};

let draftCounter = 0;
const nextKey = () => `draft-${(draftCounter += 1)}`;

function template(type: CreatableType, totp = true): Draft[] {
  const make = (name: string, kind: VaultFieldKind): Draft => ({
    key: nextKey(),
    name,
    kind,
    custom: false,
    value: "",
    existing: false,
  });
  switch (type) {
    case "login":
      return [
        make("username", "text"),
        make("password", "concealed"),
        ...(totp ? [make("one-time password", "totp")] : []),
      ];
    case "api_key":
      return [make("value", "concealed")];
    case "note":
      return [make("note", "concealed")];
    case "file":
      return [make("file", "file")];
    case "ssh_key":
      // The fingerprint is always worked out from the key; the public key
      // only needs typing for a passphrase-protected PEM key.
      return [make("private key", "concealed"), make("public key", "text")];
    case "card":
    case "identity":
      return VAULT_ITEM_TYPE_FIELDS[type].map((field) =>
        make(field.name, field.kind === "totp" ? "concealed" : field.kind),
      );
  }
}

function fromItem(item: VaultItem): Draft[] {
  const derivedNames = item.type === "ssh_key" ? ["public key", "fingerprint"] : [];
  return [...item.fields]
    .sort((a, b) => a.position - b.position)
    .map((field) => ({
      key: nextKey(),
      fieldId: field.id,
      name: field.name,
      kind: field.kind,
      custom: false,
      value: field.kind === "text" ? (field.value ?? "") : "",
      existing: true,
      ...(derivedNames.includes(field.name.toLowerCase()) ? { derived: true } : {}),
    }));
}

const PRIMARY_LABEL: Partial<Record<string, string>> = {
  value: "Key",
  "national ID number": "National ID number",
  "address 1": "Address line 1",
  "address 2": "Address line 2",
  "address 3": "Address line 3",
};
const draftLabel = (draft: Draft) => PRIMARY_LABEL[draft.name] ?? fieldLabel(draft.name);

const TYPE_OPTIONS: { value: CreatableType; label: string; description: string }[] = [
  { value: "login", label: "Login", description: "A username and password for a website." },
  { value: "api_key", label: "API key", description: "A key or token for a service." },
  { value: "note", label: "Note", description: "Private text, like recovery codes." },
  { value: "card", label: "Card", description: "A payment card's number and expiry." },
  { value: "identity", label: "Identity", description: "A name, address and ID numbers." },
  { value: "ssh_key", label: "SSH key", description: "A key pair for servers and Git." },
  { value: "file", label: "File", description: "A document or key file, up to 256 KB." },
];

/** Name placeholders that show what each type is for. */
const NAME_PLACEHOLDER: Partial<Record<CreatableType, string>> = {
  login: "GitHub",
  api_key: "OpenAI API",
  card: "Company card",
  identity: "Personal details",
  ssh_key: "Deploy key",
};

const NO_CATEGORY = "none";

/** The categories an item of this type can have, for the Category menu. */
function categoryOptions(type: CreatableType): { value: string; label: string }[] {
  const categories = Object.entries(VAULT_ITEM_CATEGORIES)
    .filter(([, owner]) => owner === type)
    .map(([category]) => ({ value: category, label: itemCategoryLabel(category) }));
  return categories.length ? [{ value: NO_CATEGORY, label: "None" }, ...categories] : [];
}

const KIND_OPTIONS: {
  value: Exclude<VaultFieldKind, "file">;
  label: string;
  description: string;
}[] = [
  { value: "text", label: "Text", description: "Shown on the page, like a username." },
  { value: "concealed", label: "Concealed", description: "Hidden until you reveal it." },
  { value: "totp", label: "One-time password", description: "A TOTP seed or otpauth:// link." },
];

function bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function toDateInput(iso: string | null): string {
  return iso ? iso.slice(0, 10) : "";
}

function TotpPreview({ seed }: { seed: string }) {
  const totp = useTotp(seed);
  if (!totp) return null;
  return (
    <span className="flex items-center gap-2">
      Current code
      <span className="font-mono font-medium text-fg tabular-nums">
        {formatTotpCode(totp.code)}
      </span>
      <TotpRing remainingMs={totp.remainingMs} periodSeconds={totp.periodSeconds} />
    </span>
  );
}

type Errors = { name?: string; fields: Record<string, string> };

export function ItemEditorPage({
  vault,
  item,
  initialType = "login",
  onClose,
  onCreate,
  onUpdate,
  onReload,
}: {
  vault: VaultSummary;
  /** Present when editing. */
  item?: VaultItem | undefined;
  initialType?: CreatableType;
  onClose: () => void;
  onCreate: (request: CreateVaultItemRequest) => Promise<void>;
  onUpdate: (request: UpdateVaultItemRequest) => Promise<void>;
  onReload: () => void;
}) {
  const editing = Boolean(item);
  // What this vault's home lets Opengeni write: types, files, one-time codes.
  const operations = vaultOperations(vault);
  const home = sourceHome(vault);
  const allowedTypes = creatableTypes(operations).filter(
    (each): each is CreatableType => each !== "passkey",
  );
  const totpAllowed = editing ? operations.updateTotp : operations.createTotp;
  const typeOptions = TYPE_OPTIONS.filter((option) => allowedTypes.includes(option.value));
  const [type, setType] = useState<CreatableType>(
    item && item.type !== "passkey"
      ? item.type
      : allowedTypes.includes(initialType)
        ? initialType
        : (allowedTypes[0] ?? initialType),
  );
  const [name, setName] = useState(item?.name ?? "");
  const [category, setCategory] = useState<string>(NO_CATEGORY);
  const categories = useMemo(() => categoryOptions(type), [type]);
  // Each row keeps its id, so removing one keeps focus and edits on the rest.
  const [websites, setWebsites] = useState<{ id: string; value: string }[]>(() =>
    (item?.websites.length ? item.websites : [""]).map((value) => ({
      id: crypto.randomUUID(),
      value,
    })),
  );
  const [expires, setExpires] = useState(toDateInput(item?.expiresAt ?? null));
  // A password manager has no place for an expiry date.
  const expiryAllowed = vault.source === "opengeni";
  // One-way: a use-only item stays use-only. Hosted vaults only, since a
  // password manager keeps its values readable there.
  const alreadyUseOnly = item?.useOnly === true;
  // Only someone who can see the values may hide them from everyone.
  const useOnlyAllowed =
    vault.source === "opengeni" && (alreadyUseOnly || item?.canReveal !== false);
  const [useOnly, setUseOnly] = useState(alreadyUseOnly);
  const useOnlyId = useId();
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    item ? fromItem(item) : template(type, totpAllowed),
  );
  const [errors, setErrors] = useState<Errors>({ fields: {} });
  const [formError, setFormError] = useState<ReactNode>(null);
  // A completed create must not be submitted again while navigation settles.
  // The ref also fences two submits before React paints the pending state.
  const submission = useRef<"idle" | "pending" | "saved">("idle");
  const [created, setCreated] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const nameId = useId();

  const touched = useRef(false);
  const changeType = (next: CreatableType) => {
    setType(next);
    setCategory(NO_CATEGORY);
    // Keep what was typed into fields that exist in both templates.
    setDrafts((current) => {
      const kept = new Map(
        current.filter((draft) => draft.value).map((draft) => [draft.name, draft]),
      );
      return [
        ...template(next, totpAllowed).map((draft) => kept.get(draft.name) ?? draft),
        ...current.filter((draft) => draft.custom),
      ];
    });
  };

  const update = (key: string, patch: Partial<Draft>) => {
    touched.current = true;
    setDrafts((current) =>
      current.map((draft) => (draft.key === key ? { ...draft, ...patch } : draft)),
    );
    setErrors((current) => {
      if (!current.fields[key]) return current;
      const fields = { ...current.fields };
      delete fields[key];
      return { ...current, fields };
    });
  };

  const showWebsites = type === "login" || type === "api_key";
  // A generated key pair brings its own public key, so its field is not asked for.
  const generatingKey =
    type === "ssh_key" &&
    drafts.some((draft) => !draft.custom && draft.name === "private key" && draft.generateKey);
  // 1Password and Proton Pass work it out themselves and refuse another value.
  const homeDerivesPublicKey = vault.source === "onepassword" || vault.source === "protonpass";
  const visibleDrafts = drafts.filter(
    (draft) =>
      !draft.removed &&
      !(
        type === "ssh_key" &&
        (generatingKey || (homeDerivesPublicKey && !draft.existing)) &&
        !draft.custom &&
        draft.name === "public key"
      ),
  );

  function validate(): Errors {
    const next: Errors = { fields: {} };
    const trimmed = name.trim();
    if (!trimmed) next.name = "Give the item a name.";
    else if (!isValidSecretName(trimmed))
      next.name = "Names can't contain /, {, }, # or \\, or start with id:.";
    const names = new Set<string>();
    for (const draft of visibleDrafts) {
      if (draft.custom) {
        const fieldName = draft.name.trim();
        if (!fieldName) next.fields[draft.key] = "Name this field.";
        else if (!isValidSecretName(fieldName) || fieldName.toLowerCase() === "otp")
          next.fields[draft.key] = "Use another name. Field names can't contain /, {, }, # or \\.";
        else if (
          type === "ssh_key" &&
          homeDerivesPublicKey &&
          !draft.existing &&
          ["public key", "fingerprint"].includes(fieldName.toLowerCase())
        )
          next.fields[draft.key] = `${home} fills this in from the private key.`;
        else if (names.has(fieldName.toLowerCase()))
          next.fields[draft.key] = "Another field already has this name.";
        names.add(fieldName.toLowerCase());
      } else names.add(draft.name);
      if (draft.kind === "totp" && draft.value.trim() && !isValidTotpInput(draft.value.trim()))
        next.fields[draft.key] =
          "That isn't a valid one-time password seed. Paste the setup key or the otpauth:// link.";
      if (draft.kind !== "file" && bytes(draft.value) > VAULT_LIMITS.textValueMaxBytes)
        next.fields[draft.key] = "This value is too large. Text can be up to 64 KB.";
      if (draft.file && draft.file.size > VAULT_LIMITS.fileValueMaxBytes)
        next.fields[draft.key] = "This file is too large. Files can be up to 256 KB.";
      const saved = draft.existing
        ? item?.fields.find((field) => field.id === draft.fieldId)
        : undefined;
      if (
        saved &&
        !draft.removed &&
        draft.kind !== saved.kind &&
        !draft.file &&
        !draft.generate &&
        !draft.value
      )
        next.fields[draft.key] = "Enter the value again to change what kind of field this is.";
    }
    if (!editing && type === "file" && !visibleDrafts.some((draft) => draft.file))
      next.fields[visibleDrafts.find((draft) => draft.kind === "file")?.key ?? ""] =
        "Choose a file.";
    const privateKey = visibleDrafts.find((draft) => !draft.custom && draft.name === "private key");
    if (!editing && type === "ssh_key" && privateKey) {
      if (!privateKey.generateKey && !privateKey.value.trim())
        next.fields[privateKey.key] = "Paste a private key, or generate a new key pair.";
      else if (
        privateKey.value.trim() &&
        !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(privateKey.value)
      )
        next.fields[privateKey.key] =
          "That isn't a private key. Paste the whole key, from -----BEGIN to -----END.";
    }
    return next;
  }

  function fieldInput(draft: Draft): VaultFieldInput | null {
    const base = { name: draft.name.trim(), ...(draft.fieldId ? { fieldId: draft.fieldId } : {}) };
    if (draft.removed) return draft.fieldId ? { ...base, remove: true } : null;
    if (draft.derived) return null;
    if (draft.file)
      return { ...base, kind: "file", fileBase64: draft.file.base64, fileName: draft.file.name };
    if (draft.generateKey && !draft.value)
      return { ...base, kind: "concealed", generateKey: { algorithm: "ed25519" } };
    if (draft.generate && !draft.value)
      return { ...base, kind: draft.kind, generate: draft.generate };
    const value = draft.kind === "totp" ? draft.value.trim() : draft.value;
    if (draft.existing) {
      // Text shows its value, so an unchanged one is skipped; concealed empty keeps the saved one.
      const original = item?.fields.find((field) => field.id === draft.fieldId);
      const kindChanged = original !== undefined && draft.kind !== original.kind;
      if (!kindChanged && (draft.kind === "text" ? value === (original?.value ?? "") : !value))
        return null;
      return { ...base, value, ...(kindChanged ? { kind: draft.kind } : {}) };
    }
    if (!value) return null;
    return { ...base, kind: draft.kind, value };
  }

  async function submit(): Promise<boolean> {
    if (submission.current !== "idle") return false;
    setFormError(null);
    const found = validate();
    setErrors(found);
    if (found.name || Object.keys(found.fields).length) return false;
    const fields = drafts
      .map(fieldInput)
      .filter((input): input is VaultFieldInput => input !== null);
    const cleanWebsites = websites.map((site) => site.value.trim()).filter(Boolean);
    const expiresAt = expires ? new Date(`${expires}T00:00:00Z`).toISOString() : null;
    submission.current = "pending";
    try {
      if (item) {
        await onUpdate({
          expectedGeneration: item.generation,
          ...(name.trim() !== item.name ? { name: name.trim() } : {}),
          ...(showWebsites ? { websites: cleanWebsites } : {}),
          expiresAt,
          ...(fields.length ? { fields } : {}),
          ...(useOnly && !alreadyUseOnly ? { useOnly: true as const } : {}),
        });
      } else {
        await onCreate({
          type,
          ...(category !== NO_CATEGORY ? { category } : {}),
          name: name.trim(),
          ...(showWebsites && cleanWebsites.length ? { websites: cleanWebsites } : {}),
          ...(expiresAt ? { expiresAt } : {}),
          fields,
          ...(useOnly ? { useOnly: true as const } : {}),
        });
        submission.current = "saved";
        setCreated(true);
      }
      return true;
    } catch (error) {
      const code = vaultErrorCode((error as { cause?: unknown }).cause ?? error);
      if (code === "vault_item_name_conflict") {
        setErrors((current) => ({
          ...current,
          name: `${vault.name} already has an item with this name. Choose another name.`,
        }));
        return false;
      }
      if (code === "vault_generation_conflict") {
        setFormError(
          <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span>Changed elsewhere since you opened it. Reload to get the latest version.</span>
            <Button type="button" variant="outline" size="sm" onClick={onReload}>
              Reload
            </Button>
          </span>,
        );
        return false;
      }
      setFormError(vaultErrorText((error as { cause?: unknown }).cause ?? error));
      return false;
    } finally {
      if (submission.current !== "saved") submission.current = "idle";
    }
  }

  const kindChoices = useMemo(
    () =>
      KIND_OPTIONS.filter((option) => option.value !== "totp" || totpAllowed).map((option) => ({
        value: option.value,
        label: option.label,
        description: option.description,
      })),
    [totpAllowed],
  );

  const renderDraft = (draft: Draft) => {
    const error = errors.fields[draft.key];
    // A saved file or one-time code this vault's home won't take from Opengeni.
    const lockedHere =
      draft.existing &&
      ((draft.kind === "file" && !operations.writeFiles) ||
        (draft.kind === "totp" && !operations.updateTotp));
    const removable =
      draft.custom ||
      (draft.existing &&
        operations.removeField &&
        !lockedHere &&
        !draft.derived &&
        draft.name !== VAULT_DEFAULT_PRIMARY_FIELD[type]);
    const removeButton = removable ? (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={`Remove ${draft.custom && !draft.name ? "field" : draftLabel(draft)}`}
        onClick={() =>
          draft.existing
            ? update(draft.key, { removed: true })
            : setDrafts((current) => current.filter((each) => each.key !== draft.key))
        }
        className={cn("text-fg-muted hover:text-danger", HIT_AREA)}
      >
        <Trash2Icon aria-hidden="true" />
      </Button>
    ) : null;
    const keepHint =
      draft.existing && draft.kind !== "text" ? "Leave empty to keep the saved value." : undefined;

    let control: ReactNode;
    let hint: ReactNode = keepHint;
    if (draft.derived) {
      return (
        <Field key={draft.key} label={draftLabel(draft)} group>
          <div className="flex min-w-0 flex-col gap-1">
            <p className="m-0 min-w-0 font-mono text-xs leading-5 break-all text-fg">
              {draft.value || "—"}
            </p>
            <p className="m-0 text-xs leading-4.5 text-fg-muted">
              Updated from the private key when you change it.
            </p>
          </div>
        </Field>
      );
    } else if (lockedHere) {
      const saved = item?.fields.find((field) => field.id === draft.fieldId);
      return (
        <Field key={draft.key} label={draftLabel(draft)} group>
          <p className="m-0 min-w-0 text-sm text-fg-muted">
            {draft.kind === "file" && saved?.fileName ? (
              <span className="text-fg">{saved.fileName}. </span>
            ) : null}
            Change it in {home}.
          </p>
        </Field>
      );
    } else if (draft.kind === "file") {
      control = (
        <div className="flex min-w-0 items-center gap-3">
          <Button
            type="button"
            variant="outline"
            onClick={() => fileInput.current?.click()}
            className="pointer-coarse:h-11"
          >
            <UploadIcon aria-hidden="true" />
            {draft.file || draft.existing ? "Replace file" : "Choose file"}
          </Button>
          <span className="min-w-0 truncate text-sm text-fg-muted">
            {draft.file
              ? draft.file.name
              : draft.existing
                ? item?.fields.find((field) => field.id === draft.fieldId)?.fileName
                : "Up to 256 KB"}
          </span>
          <input
            ref={fileInput}
            type="file"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={async (event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              const buffer = new Uint8Array(await file.arrayBuffer());
              let binary = "";
              for (const byte of buffer) binary += String.fromCharCode(byte);
              update(draft.key, {
                file: { name: file.name, base64: btoa(binary), size: file.size },
              });
            }}
          />
        </div>
      );
      hint = undefined;
    } else if (draft.kind === "text") {
      control = (
        <TextInput
          value={draft.value}
          onChange={(event) => update(draft.key, { value: event.target.value })}
          autoComplete="off"
          suppressAutofill
          spellCheck={false}
          className={type === "ssh_key" && draft.name === "public key" ? "font-mono" : undefined}
        />
      );
      if (type === "ssh_key" && draft.name === "public key" && !draft.custom)
        hint = "Filled in from the private key. Only needed for a passphrase-protected PEM key.";
    } else if (draft.kind === "totp") {
      control = (
        <SecretInput
          value={draft.value}
          onChange={(event) => update(draft.key, { value: event.target.value })}
          placeholder={draft.existing ? "Unchanged" : "Setup key or otpauth:// link"}
        />
      );
      if (draft.value.trim() && isValidTotpInput(draft.value.trim()))
        hint = <TotpPreview seed={draft.value.trim()} />;
    } else if (type === "ssh_key" && draft.name === "private key" && !draft.custom) {
      control = (
        <div className="flex min-w-0 flex-col gap-2">
          {draft.generateKey ? (
            <p className="rounded-[10px] border border-dashed border-border-strong px-3 py-3 text-sm leading-5 text-fg-muted">
              A new Ed25519 key pair is made when you save.
            </p>
          ) : (
            <TextArea
              rows={6}
              value={draft.value}
              onChange={(event) => update(draft.key, { value: event.target.value })}
              placeholder={draft.existing ? "Unchanged" : "-----BEGIN OPENSSH PRIVATE KEY-----"}
              className="font-mono text-xs"
              spellCheck={false}
              autoComplete="off"
            />
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start pointer-coarse:h-11"
            aria-pressed={Boolean(draft.generateKey)}
            onClick={() => update(draft.key, { value: "", generateKey: !draft.generateKey })}
          >
            <KeyRoundIcon aria-hidden="true" />
            {draft.generateKey ? "Paste a key instead" : "Generate key pair"}
          </Button>
        </div>
      );
      hint = draft.generateKey
        ? "The private key stays in the vault. Copy the public key from the item once it's saved."
        : (keepHint ?? "The public key and fingerprint are filled in from it.");
    } else if (type === "note" && draft.name === "note") {
      control = (
        <TextArea
          rows={6}
          value={draft.value}
          onChange={(event) => update(draft.key, { value: event.target.value })}
          placeholder={draft.existing ? "Unchanged" : undefined}
          className="font-mono text-xs"
          spellCheck={false}
        />
      );
    } else {
      const passwordLike = draft.name === "password" || draft.custom;
      control = (
        <div className="flex min-w-0 items-start gap-2">
          <SecretInput
            key={`${draft.key}-${draft.revealNonce ?? 0}`}
            className="min-w-0 flex-1"
            value={draft.value}
            defaultRevealed={Boolean(draft.revealNonce)}
            onChange={(event) =>
              update(draft.key, { value: event.target.value, generate: undefined })
            }
            placeholder={draft.existing ? "Unchanged" : undefined}
          />
          {passwordLike ? (
            <PasswordGeneratorPopover
              onUse={(password) =>
                update(draft.key, { value: password, revealNonce: (draft.revealNonce ?? 0) + 1 })
              }
            />
          ) : null}
        </div>
      );
    }

    if (draft.custom) {
      return (
        <div
          key={draft.key}
          className="flex min-w-0 flex-col gap-2 rounded-[10px] border border-border p-3"
        >
          <div className="flex min-w-0 items-end gap-2">
            <Field
              label="Field name"
              className="min-w-0 flex-1"
              error={error && !draft.value ? error : undefined}
            >
              <TextInput
                value={draft.name}
                onChange={(event) => update(draft.key, { name: event.target.value })}
                suppressAutofill
              />
            </Field>
            <SelectMenu
              aria-label="Field kind"
              options={kindChoices}
              value={draft.kind === "file" ? "concealed" : draft.kind}
              onValueChange={(kind) => update(draft.key, { kind: kind as VaultFieldKind })}
              className="w-44"
              align="end"
            />
            {removeButton}
          </div>
          <Field
            label={`${draft.name.trim() ? fieldLabel(draft.name.trim()) : "Field"} value`}
            hint={hint}
            error={draft.value ? error : undefined}
          >
            {control}
          </Field>
        </div>
      );
    }

    return (
      <Field
        key={draft.key}
        label={draftLabel(draft)}
        optional={draft.kind === "totp" || (draft.kind === "text" && !draft.existing)}
        hint={hint}
        error={error}
        aside={removeButton}
      >
        {control}
      </Field>
    );
  };

  return (
    <FlushFormPage
      backLabel={item ? item.name : vault.name}
      onClose={onClose}
      title={item ? `Edit ${item.name}` : `New ${itemTypeNoun(type)}`}
      description={
        editing ? undefined : `Saved to ${vault.name}. Agents use it by reference, never by value.`
      }
      submitLabel={item ? "Save" : "Save item"}
      pendingLabel="Saving…"
      submitDisabled={created}
      error={formError}
      onSubmit={async (event) => {
        event.preventDefault();
        return await submit();
      }}
    >
      <FieldStack>
        {!editing && typeOptions.length > 1 ? (
          typeOptions.length > 4 ? (
            <Field label="Type">
              <SelectMenu
                options={typeOptions.map((option) => ({
                  ...option,
                  leading: <ItemTypeGlyph type={option.value} />,
                }))}
                value={type}
                onValueChange={changeType}
                size="md"
                className="w-full sm:w-72"
              />
            </Field>
          ) : (
            <Field label="Type" group>
              <SegmentedControl
                options={typeOptions.map(({ value, label }) => ({ value, label }))}
                value={type}
                onValueChange={changeType}
                fullWidth
              />
            </Field>
          )
        ) : null}
        {!editing && categories.length ? (
          <Field
            label="Category"
            optional
            hint="Says what kind it is, here and in the password manager it's saved to."
          >
            <SelectMenu
              options={categories}
              value={category}
              onValueChange={setCategory}
              size="md"
              className="w-full sm:w-72"
            />
          </Field>
        ) : null}
        <Field label="Name" error={errors.name} id={nameId}>
          <TextInput
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (errors.name) setErrors((current) => ({ ...current, name: undefined }));
            }}
            placeholder={NAME_PLACEHOLDER[type]}
            maxLength={VAULT_LIMITS.nameMaxChars}
            suppressAutofill
          />
        </Field>
        {showWebsites ? (
          <Field label={websites.length > 1 ? "Websites" : "Website"} optional>
            <div className="flex min-w-0 flex-col gap-2">
              {websites.map((site, index) => (
                <div key={site.id} className="flex min-w-0 items-center gap-2">
                  <TextInput
                    value={site.value}
                    aria-label={`Website ${index + 1}`}
                    onChange={(event) =>
                      setWebsites((current) =>
                        current.map((each) =>
                          each.id === site.id ? { ...each, value: event.target.value } : each,
                        ),
                      )
                    }
                    placeholder="github.com"
                    inputMode="url"
                    suppressAutofill
                    className="min-w-0 flex-1"
                  />
                  {websites.length > 1 ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Remove website ${index + 1}`}
                      onClick={() =>
                        setWebsites((current) => current.filter((each) => each.id !== site.id))
                      }
                      className={cn("text-fg-muted hover:text-danger", HIT_AREA)}
                    >
                      <Trash2Icon aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              ))}
              {websites.length < VAULT_LIMITS.websitesPerItem ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="-ml-2.5 self-start text-fg-muted hover:text-fg pointer-coarse:h-11"
                  onClick={() =>
                    setWebsites((current) => [...current, { id: crypto.randomUUID(), value: "" }])
                  }
                >
                  <PlusIcon aria-hidden="true" />
                  Add website
                </Button>
              ) : null}
            </div>
          </Field>
        ) : null}
        {visibleDrafts.map(renderDraft)}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-ml-2.5 self-start text-fg-muted hover:text-fg pointer-coarse:h-11"
          onClick={() =>
            setDrafts((current) => [
              ...current,
              {
                key: nextKey(),
                name: "",
                kind: "concealed",
                custom: true,
                value: "",
                existing: false,
              },
            ])
          }
        >
          <PlusIcon aria-hidden="true" />
          Add field
        </Button>
        {expiryAllowed ? (
          <Field
            label="Expires"
            optional
            hint="Agents still get it after this date; it's marked Expired."
          >
            <TextInput
              type="date"
              value={expires}
              onChange={(event) => setExpires(event.target.value)}
              className="w-48"
            />
          </Field>
        ) : null}
        {useOnlyAllowed ? (
          <div className="flex items-start justify-between gap-4">
            <label htmlFor={useOnlyId} className="flex min-w-0 flex-col gap-0.5">
              <span className="text-sm leading-5 font-medium text-fg">Use only</span>
              <span className="text-xs leading-4.5 text-fg-muted">
                {alreadyUseOnly
                  ? "Values can be replaced but never shown again."
                  : "Agents can use the values, but nobody can see them again, you included. Can't be undone."}
              </span>
            </label>
            <Switch
              id={useOnlyId}
              checked={useOnly}
              disabled={alreadyUseOnly}
              disabledReason={alreadyUseOnly ? "Use only can't be turned off." : undefined}
              onCheckedChange={setUseOnly}
            />
          </div>
        ) : null}
      </FieldStack>
    </FlushFormPage>
  );
}
