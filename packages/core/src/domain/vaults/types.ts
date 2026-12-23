import type { EnvironmentsEncryptionKey } from "@opengeni/config";
import type { AccessGrant, SecretClock } from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import type { VaultProviderRegistry } from "@opengeni/vaults";

export interface VaultServiceDeps {
  db: Database;
  /**
   * The variable-set envelope key (`OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY`);
   * null when unconfigured, which fails value reads and writes with
   * `encryption_key_missing`.
   */
  encryptionKey: EnvironmentsEncryptionKey | null;
  /** Provider vaults (1Password, host); none configured by default. */
  providers?: VaultProviderRegistry;
  clock?: SecretClock;
}

/**
 * A person or API key calling the vault API. Routes check the permission each
 * operation needs; the actor carries what the service needs on top of that.
 */
export interface VaultRequestActor {
  grant: AccessGrant;
  /**
   * The caller administers the organization (its owner or an admin, see
   * `authorizationHoldsOrganizationAdministration`): organization vaults.
   */
  accountAdmin: boolean;
  /**
   * The request comes from the person's own Opengeni sign-in (browser,
   * desktop or phone app), not an agent, personal key or integration acting
   * as them. Only such a request may change which secrets need approval.
   */
  personSignedIn?: boolean;
}
