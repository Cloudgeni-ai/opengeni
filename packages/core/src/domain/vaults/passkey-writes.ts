import {
  getProviderVaultItemRef,
  isVaultError,
  listItemsNeedingApproval,
  VaultError,
  type VaultItemRow,
  type VaultRow,
} from "@opengeni/db";
import type { ProviderPasskey, VaultProvider } from "@opengeni/vaults";
import {
  assertProviderVaultWritable,
  effectiveProviderOperations,
  mutationContext,
  mutationFailure,
  providerFailure,
  providerFor,
  refreshAndFind,
  type ProviderWriteDeps,
  type ProviderWriteOutcome,
} from "./provider-writes";
import { storableProviderRef } from "./provider-sync";

/** A passkey a browser registered, in whichever base64 spelling it came. */
export type RegisteredPasskey = Omit<ProviderPasskey, "backupEligibility" | "backupState"> & {
  /** Absent when it is not known; the site then saw it as not backed up. */
  backupEligibility?: boolean | undefined;
  backupState?: boolean | undefined;
};

type PasskeyVaultProvider = VaultProvider &
  Required<Pick<VaultProvider, "savePasskey" | "readPasskeys">>;

function base64url(value: string): string {
  return value.replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

/** The vault's provider when it can keep passkeys, else null. */
export async function passkeyVaultProvider(
  deps: ProviderWriteDeps,
  vault: VaultRow,
): Promise<PasskeyVaultProvider | null> {
  const provider = await providerFor(deps, vault);
  return provider.savePasskey && provider.readPasskeys ? (provider as PasskeyVaultProvider) : null;
}

/** A registered passkey as a password manager holds it. */
function asProviderPasskey(passkey: RegisteredPasskey): ProviderPasskey {
  return {
    ...passkey,
    credentialId: base64url(passkey.credentialId),
    userHandle: passkey.userHandle && base64url(passkey.userHandle),
    privateKey: base64url(passkey.privateKey),
    backupEligibility: passkey.backupEligibility ?? false,
    backupState: passkey.backupState ?? false,
  };
}

function noPasskeysIn(vault: VaultRow): VaultError {
  return new VaultError(
    "vault_operation_unsupported",
    `Opengeni can't save passkeys in ${vault.name}`,
    { vaultId: vault.id, itemType: "passkey" },
  );
}

/**
 * Logins that ask a person before each use, as the vault's provider names them.
 * A browser never loads a passkey from one, so a new passkey there would be out
 * of reach at once.
 */
async function loginsThatAsk(deps: ProviderWriteDeps, vault: VaultRow): Promise<string[]> {
  const scope = deps.context.kind === "principal" ? deps.context.principal : deps.context;
  const itemIds = await listItemsNeedingApproval(
    deps.db,
    { accountId: scope.accountId, workspaceId: scope.workspaceId },
    vault.id,
  );
  const refs = await Promise.all(
    itemIds.map(async (itemId) => {
      try {
        const ref = await getProviderVaultItemRef(deps.db, deps.context, {
          vaultId: vault.id,
          itemId,
        });
        return [ref.providerItemRef];
      } catch (error) {
        // The rule outlived its item.
        if (isVaultError(error) && error.code === "vault_item_not_found") return [];
        throw error;
      }
    }),
  );
  return refs.flat();
}

/**
 * Keeps a passkey in a connected vault and reads it back from there, so that a
 * caller holding the only other copy knows it may let go of it. Like every
 * provider write it is never retried: an unknown outcome is thrown as such.
 */
export async function saveProviderPasskey(
  deps: ProviderWriteDeps,
  input: { vault: VaultRow; passkey: RegisteredPasskey; name: string; websites: string[] },
): Promise<ProviderWriteOutcome & { providerItemRef: string }> {
  const { vault, name, websites } = input;
  const passkey = asProviderPasskey(input.passkey);
  assertProviderVaultWritable(vault);
  const provider = await passkeyVaultProvider(deps, vault);
  if (!provider) throw noPasskeysIn(vault);
  const operations = effectiveProviderOperations(vault, provider);
  if (!operations.updateItem || !operations.createItemTypes.includes("login")) {
    throw new VaultError(
      "vault_operation_unsupported",
      `${vault.name} does not allow adding logins and changing them, which saving a passkey needs`,
      { vaultId: vault.id, itemType: "passkey" },
    );
  }
  const vaultRef = vault.providerVaultRef ?? "";
  const notOn = await loginsThatAsk(deps, vault);
  let itemRef: string;
  try {
    const saved = await provider.savePasskey(mutationContext(deps, vault), vaultRef, {
      passkey,
      name,
      websites,
      ...(notOn.length > 0 ? { notOn } : {}),
    });
    itemRef = saved.externalItemId;
  } catch (error) {
    return await mutationFailure(deps, vault, error, "saving the passkey");
  }
  // The mirror shows the item whatever the check below finds.
  const outcome = await refreshAndFind(deps, vault, storableProviderRef(itemRef));
  await raiseProviderSignCount(deps, { vault, provider, itemRef, passkey });
  await assertPasskeyStored(deps, { vault, provider, itemRef, passkey });
  return { ...outcome, providerItemRef: itemRef };
}

/** Refuses to count a passkey as saved unless the vault gives the same one back. */
export async function assertPasskeyStored(
  deps: ProviderWriteDeps,
  input: {
    vault: VaultRow;
    provider: PasskeyVaultProvider;
    itemRef: string;
    passkey: ProviderPasskey;
  },
): Promise<void> {
  const { vault, provider, itemRef, passkey } = input;
  const stored = await storedPasskey(deps, vault, provider, itemRef, passkey.credentialId);
  if (
    stored?.rpId !== passkey.rpId ||
    stored.userHandle !== passkey.userHandle ||
    stored.privateKey !== passkey.privateKey ||
    stored.signCount < passkey.signCount
  ) {
    throw new VaultError(
      "provider_outcome_unknown",
      `${vault.name} accepted the passkey but did not give the same one back`,
      { vaultId: vault.id },
    );
  }
}

/** Raises the count of a passkey `itemRef` holds if it is behind, then checks
 * that the vault gives the same passkey back. */
export async function confirmProviderPasskey(
  deps: ProviderWriteDeps,
  input: { vault: VaultRow; itemRef: string; passkey: RegisteredPasskey },
): Promise<void> {
  const { vault, itemRef } = input;
  assertProviderVaultWritable(vault);
  const provider = await passkeyVaultProvider(deps, vault);
  if (!provider) throw noPasskeysIn(vault);
  const passkey = asProviderPasskey(input.passkey);
  await raiseProviderSignCount(deps, { vault, provider, itemRef, passkey });
  await assertPasskeyStored(deps, { vault, provider, itemRef, passkey });
}

/**
 * The passkeys a connected login holds, with their keys, to put on its copy
 * elsewhere. All of them or a refusal: a copy that lacks one must not replace
 * the original.
 */
export async function passkeysToMove(
  deps: ProviderWriteDeps,
  vault: VaultRow,
  item: VaultItemRow,
  itemRef: string,
): Promise<ProviderPasskey[]> {
  const provider = await providerFor(deps, vault);
  let read: ProviderPasskey[] = [];
  try {
    read =
      (await provider.readPasskeys?.(
        mutationContext(deps, vault),
        vault.providerVaultRef ?? "",
        itemRef,
      )) ?? [];
  } catch (error) {
    providerFailure(error);
  }
  const held = item.providerPasskeys ?? [];
  if (!held.every(({ credentialId }) => read.some((key) => key.credentialId === credentialId))) {
    throw new VaultError(
      "vault_operation_unsupported",
      `${vault.name} doesn't give out the passkey of ${item.name}, so nothing was moved. A copy leaves the passkey on the original.`,
      { itemId: item.id, vaultId: vault.id },
    );
  }
  // The count kept here is ahead where the provider can't store one.
  const signCount = Number(item.passkeySignCount ?? 0);
  return read.map((key) => ({ ...key, signCount: Math.max(key.signCount, signCount) }));
}

async function storedPasskey(
  deps: ProviderWriteDeps,
  vault: VaultRow,
  provider: PasskeyVaultProvider,
  itemRef: string,
  credentialId: string,
): Promise<ProviderPasskey | undefined> {
  try {
    const context = mutationContext(deps, vault);
    const stored = await provider.readPasskeys(context, vault.providerVaultRef ?? "", itemRef);
    return stored.find((candidate) => candidate.credentialId === credentialId);
  } catch (error) {
    return providerFailure(error);
  }
}

/** Raises the count of a passkey kept in a connected vault, if it is behind. */
export async function raiseProviderSignCount(
  deps: ProviderWriteDeps,
  input: {
    vault: VaultRow;
    provider: PasskeyVaultProvider;
    itemRef: string;
    passkey: Pick<ProviderPasskey, "credentialId" | "signCount">;
  },
): Promise<void> {
  const { vault, provider, itemRef, passkey } = input;
  const credentialId = base64url(passkey.credentialId);
  const stored = await storedPasskey(deps, vault, provider, itemRef, credentialId);
  if (!stored || stored.signCount >= passkey.signCount || !provider.updatePasskeySignCount) return;
  try {
    await provider.updatePasskeySignCount(
      mutationContext(deps, vault),
      vault.providerVaultRef ?? "",
      itemRef,
      { credentialId, signCount: passkey.signCount },
    );
  } catch (error) {
    await mutationFailure(deps, vault, error, "the passkey's sign-in count");
  }
}
