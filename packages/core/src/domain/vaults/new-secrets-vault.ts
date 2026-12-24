/**
 * The connected vault a person chose for new secrets (docs/secrets.md, "Where
 * new secrets go"). A save that would go to Private goes there, or is refused
 * with the reason; it never goes to another vault instead.
 */
import {
  secretNameKey,
  VAULT_LIMITS,
  type HumanInputNewSecretsVault,
  type HumanInputSecretSpec,
  type VaultErrorCode,
} from "@opengeni/contracts";
import {
  getVault,
  getVaultItem,
  listVaultItems,
  VaultError,
  type AnswerNewSecretsVault,
  type Database,
  type VaultDbContext,
  type VaultItemRow,
} from "@opengeni/db";
import {
  writeProviderVaultItemOutcome,
  type ProviderFieldChange,
  type ProviderWriteDeps,
} from "./provider-writes";

/**
 * Failures raised only before anything was written: the chosen vault can't
 * take this save. A save with an unknown outcome, or one not listed yet,
 * keeps its own words.
 */
export const CHOSEN_VAULT_UNUSABLE: ReadonlySet<VaultErrorCode> = new Set([
  "vault_read_only",
  "vault_permission_denied",
  "vault_operation_unsupported",
  "encryption_key_missing",
  "provider_auth_invalid",
  "provider_auth_expired",
  "provider_rate_limited",
  "provider_unavailable",
  "provider_locked",
]);

export async function vaultItemNamed(
  db: Database,
  context: VaultDbContext,
  vaultId: string,
  name: string,
): Promise<VaultItemRow | null> {
  const page = await listVaultItems(db, context, {
    vaultId,
    q: name,
    limit: VAULT_LIMITS.searchResultsMax,
  });
  return page.items.find((item) => secretNameKey(item.name) === secretNameKey(name)) ?? null;
}

/** Why the chosen vault can't take an answer now, as far as Opengeni knows without asking it. */
export function newSecretsVaultProblem(
  vault: AnswerNewSecretsVault,
): HumanInputNewSecretsVault["problem"] {
  if (!vault.availableHere) return "not_available_here";
  if (!vault.reachable) return "not_in_chat_list";
  if (vault.mode !== "read_write") return "read_only";
  return vault.syncStatus === "auth_expired" ? "needs_sign_in" : null;
}

/** Saves one item in the chosen vault: a new version of an item with that name, else a new item. */
export async function saveInNewSecretsVault(
  deps: ProviderWriteDeps,
  input: {
    vaultId: string;
    item: Pick<HumanInputSecretSpec, "website"> & {
      name: string;
      type: HumanInputSecretSpec["itemType"];
      fields: readonly ProviderFieldChange[];
    };
  },
): Promise<{ vaultName: string; itemName: string }> {
  const { item } = input;
  const vault = await getVault(deps.db, deps.context, { vaultId: input.vaultId });
  const named = await vaultItemNamed(deps.db, deps.context, vault.id, item.name);
  const existing = named ? await getVaultItem(deps.db, deps.context, { itemId: named.id }) : null;
  // Saved but not listed yet is still saved; the reference works once it is.
  await writeProviderVaultItemOutcome(deps, {
    vault,
    existing: existing && {
      itemId: existing.id,
      name: existing.name,
      type: existing.type,
      category: existing.category,
      websites: existing.websites,
      fields: existing.fields,
    },
    change: {
      ...(existing ? {} : { type: item.type, name: item.name }),
      ...(item.website && !existing?.websites.length ? { websites: [item.website] } : {}),
      fields: item.fields,
    },
  });
  return { vaultName: vault.name, itemName: existing?.name ?? item.name };
}

const ANSWER_PROBLEM_REASONS: Record<
  Exclude<HumanInputNewSecretsVault["problem"], null | "needs_sign_in">,
  string
> = {
  not_available_here:
    "it isn't available in this workspace. You can add this workspace under Available in… on the vault's page",
  not_in_chat_list: "this chat's own list of vaults leaves it out",
  read_only: "it is read-only",
};

/** The refusal of an answer, in words for the person who typed it. */
export function answerNotSavedMessage(input: {
  item: string;
  vault: string;
  reason: keyof typeof ANSWER_PROBLEM_REASONS | VaultError;
}): string {
  const { item, vault, reason } = input;
  if (reason instanceof VaultError && !CHOSEN_VAULT_UNUSABLE.has(reason.code)) {
    // Such as an unknown outcome, which says itself that it may have been saved.
    return `${reason.message.replace(/\.$/u, "")}. What you typed is still here.`;
  }
  const why = reason instanceof VaultError ? reason.message : ANSWER_PROBLEM_REASONS[reason];
  return `${item} was not saved. You chose ${vault} for new secrets, and it can't be used now: ${why.replace(/\.$/u, "")}. What you typed is still here: try again, or choose another place under Save to.`;
}
