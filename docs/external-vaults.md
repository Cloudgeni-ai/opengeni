# Connected and externally hosted vaults

Connected vaults use the [native secrets model](secrets.md): the same ownership,
availability, references, paginated discovery and execution-time resolution.
They are not a second environment-variable system. Opengeni mirrors names,
websites and field metadata, never item values. Some providers require a full
item fetch/decryption to discover its fields; those values stay inside the
adapter, not in the mirror or listing result. References resolve values at
execution time. Connection credentials are encrypted separately from the mirror.

## Choose the connection

| Source | Access path | First-wave boundaries |
|---|---|---|
| 1Password | Service-account token and official SDK | Every category read as its type and category; create every type and category except passkeys; add, replace and remove file fields; Archive (shared by everyone with the vault). |
| Proton Pass | Scoped personal access token and operator-installed official CLI | Create logins, notes, API keys, cards, identities, SSH keys and Wi-Fi items and move them to Trash; no updates, field removal, vault creation or file uploads. |
| Keeper Secrets Manager | One-time token exchanged for bound SDK configuration | Shared folders are vaults; create and update logins, notes, API keys, cards, identities and SSH keys; no Archive or permanent-delete action. |
| Bitwarden Password Manager (bitwarden.com, bitwarden.eu, self-hosted, Vaultwarden) | The account's personal API key plus its master password once, over the server's client API; decrypted inside Opengeni | My vault and each organization collection the account can open are vaults; create, read and update every item type, SSH keys included; add, replace and remove attachments; Archive (per person) where the server has it, otherwise Trash. Not Bitwarden Secrets Manager. |
| External vault | Signed remote provider implemented by the embedding product | One connection can expose several vaults, with explicit operation capabilities. |
| AWS Secrets Manager, Azure Key Vault, Google Secret Manager | The workspace's [cloud identity](credentials.md#cloud-identities); no stored credential | Read-only. Each region, key vault or project is a vault; each secret is an `api_key` item with one concealed field, `value`. |
| In-process host | Existing `connectionCredentials.vaultProvider` port | Remains supported; no remote endpoint is required. |

Do not infer every operation from a generic read-write label. Provider and
vault capabilities are intersected with the linked mode and current native
authority. `writeAccess: unknown` means upstream does not expose its grant;
it does not certify write permission. Upstream can still refuse an operation.

## Item types

Every item has one of eight types, and may have a category that says more
precisely what it is:

| Type | Standard fields | Typical categories |
|---|---|---|
| `login` | username, password, one-time password | |
| `api_key` | value | `password`, `database`, `server`, `wifi`, `email_account`, `software_license`, `crypto_wallet` |
| `note` | note | `bank_account`, `passport`, `driver_license`, `national_id`, `membership`, `reward_program`, `outdoor_license`, `medical_record`, `health_insurance`, `birth_certificate`, `email_alias` |
| `card` | cardholder name, brand, number, expiry month, expiry year, security code | |
| `identity` | title, first, middle and last name, username, company, email, phone, address 1 to 3, city, state, postal code, country, national ID number, passport number, license number | `person`, `address` |
| `ssh_key` | private key, public key, fingerprint | |
| `file` | file | `photo` |
| `passkey` | (fixed passkey fields) | |

- **Standard fields** are named the same in every vault. A provider stores
  them in its own built-in slots, and a write may use a provider's other name
  for one (a card's `cvv` or `verification number` is its `security code`).
  Every other field is kept as a custom field under its own name.
- **Categories** are lower-case tokens. The ones above have the same meaning
  in every vault; a provider category Opengeni does not know is kept as the
  token of its own name. A provider with a native slot for the type or
  category uses it (1Password's Database category, Keeper's
  `databaseCredentials` record type, Proton's Wi-Fi item). One without (a
  Bitwarden API key, a Proton note with a category) keeps the type and
  category in a text field named `opengeni.type`, such as `api_key/database`.
  Opengeni hides that field when it reads the item, so the item reads back
  as written and moves between providers without losing its type. In the
  provider's own app it shows as an ordinary custom field; deleting it there
  only makes the item read as the provider's own type.
- **SSH keys.** Opengeni keeps an SSH key's public key and fingerprint in step
  with its private key: they are worked out from the private key whenever it
  is written, and a public key that belongs to another key is refused. A
  passphrase-protected PEM key cannot be read without its passphrase, so its
  public key must be given; the fingerprint is then derived from it. A
  fingerprint sent together with a private key is replaced by the key's real
  one. 1Password and Proton Pass work both out themselves and have no place
  for another value: one that does not belong to the saved private key is
  refused before anything is saved. They therefore take a passphrase-protected
  PEM key only without its public key. `generateKey` (`{"algorithm":
  "ed25519"}` or `"rsa4096"`) on the `private key` field makes a new key pair
  inside Opengeni; only the public key and fingerprint ever reach the agent.
- **Passkeys** are fully usable in hosted vaults, where Opengeni holds the
  private key and signs for agents' browsers. A passkey an agent registers is
  saved there, or in the connected vault the person chose for new secrets when
  that is Bitwarden or Vaultwarden
  ([Saving passkeys](#saving-passkeys-in-a-password-manager)). A passkey held
  in a connected password manager is
  usable too wherever the provider gives API clients its key: a Bitwarden or
  Vaultwarden login with a passkey, a Keeper login record with a passkey, a
  Proton Pass login with a passkey. The mirror keeps only which items hold a
  passkey (credential id, site and account name), so those items show
  `hasPasskey` and match a `passkey` search; the private key is read live
  from the provider whenever a browser needs it and is never stored in
  Opengeni. A browser keeps what it read for at most a minute of actions, so a
  passkey changed in the password manager reaches the next action after that;
  an item withdrawn, archived or put under approval here leaves the browser
  before the next action. After a sign-in the signature counter is written back to
  Bitwarden and Keeper (not through a read-only link); the Proton Pass CLI
  cannot edit items, so Opengeni keeps the higher count itself. A collection
  that hides passwords from the account also withholds its passkeys, and an
  item that needs approval for each use is never loaded into a browser. Only
  ECDSA P-256 passkeys, the kind these providers create, can be used.
  Browser imports preserve per-credential backup eligibility (BE) and backup
  state (BS) when supplied. Bitwarden/Vaultwarden and Proton Pass credentials
  use BE=true and BS=true, matching their authenticators; a false BE on an imported
  assertion can be rejected even when its signature is correct. New
  registrations in an agent's browser are backed up (BE and BS true), as in a
  password manager; hosted items retain the flags the browser reported. Older hosted items and
  providers that do not supply flags retain the existing false defaults; do
  not change all authenticators to backed-up credentials, because a relying
  party requires BE to match the original registration.
  The private sync negotiates flag support without changing older controllers'
  strict payload shape. Those controllers still load credentials with their
  existing false defaults; backed-up credentials need an updated controller.
  Keeper's public record format does not supply these flags, and its
  authenticator's registration flags have not been verified. Keeper imports
  therefore keep the existing defaults; this does not establish compatibility
  with relying parties that enforce BE continuity for Keeper registrations.
  1Password's SDK does not expose passkeys, so a 1Password login's passkey is
  kept untouched by every update but not usable: agents sign in with that
  item's password or one-time password, or the passkey is kept in a provider
  that supports it.
- **No silent fallbacks.** A vault that has no place for a type refuses it
  with `vault_operation_unsupported`, naming the types it can store in
  `details.allowedItemTypes`. A provider that can store the type but not one
  of its fields (a Proton Pass identity has no `title`) refuses the write
  with the reason before anything is saved.

### Saving passkeys in a password manager

A passkey saved in Bitwarden or Vaultwarden is an ordinary Bitwarden passkey:
it also signs in from Bitwarden's own apps and browser extension.

- **New ones.** With such a vault chosen under
  [Where new secrets go](secrets.md#agent-tools), a passkey registered in
  an agent's browser is added to the only login for the same site and account,
  if that login has no passkey yet and doesn't need approval before each use,
  else to a new login. It is saved in the person's Private vault first, and
  archived there only after it has been read back from the chosen vault. If that
  vault refuses it or can't be reached, it stays in Private with the reason. If
  the turn ends halfway, it can be in both places. **Move** puts that right, and
  so does the same browser once it has loaded the vault's copy: that copy gets the
  higher sign-in count and is read back before the Private one is archived.
- **Existing ones.** **Move** takes a passkey from an Opengeni vault to a
  connected one with the same credential ID, user handle and sign count. The
  original is archived only after the copy has been read back. A passkey can't
  be copied, since two copies would count their sign-ins apart.
- **Only P-256 keys.** Bitwarden holds no other kind. Agents' browsers offer a
  site that kind first; a passkey of another kind stays in Opengeni.
- **Backup flags.** Bitwarden's apps report every passkey as backed up.
  Opengeni marks a moved passkey that was registered as not backed up, and
  keeps signing with the original flags. A site that checks them can still
  refuse that passkey from Bitwarden's own apps; register a new one there.

| Provider | Saving passkeys |
|---|---|
| Bitwarden, Vaultwarden | Yes, in a vault where Opengeni can add and change logins. |
| Keeper | No. Opengeni reads passkeys and raises their counts, but writing new ones is not verified. |
| Proton Pass | No. Its CLI can't add a passkey to an item. |
| 1Password | No. Its SDK does not expose passkeys. |

With the providers that can't, new passkeys stay in Opengeni's own vaults.

### What each provider creates

| Provider | Created as its own kind | Notes |
|---|---|---|
| Hosted | every type | Categories are stored with the item. |
| 1Password | every type and category except passkeys | Each category is 1Password's own (an `identity` with category `person` is a Person, a `note` with `bank_account` a Bank Account); a category 1Password lacks is kept in `opengeni.type` on the plain form. An SSH key's public key and fingerprint are 1Password's own derived values; another value is refused. |
| Bitwarden | login, note, card, identity, SSH key | API keys and files are secure notes with `opengeni.type`; files are attachments. |
| Keeper | login, note, card (`bankCard`), identity (`contact`, `address`), SSH key (`sshKeys`), API key categories `server` (`serverCredentials`) and `database` (`databaseCredentials`) | Other API keys are `encryptedNotes` records with `opengeni.type`. A record's type cannot change once created. |
| Proton Pass | login, note, card, identity, SSH key, Wi-Fi | Other API keys and notes with a category are custom items with `opengeni.type`. Logins, cards, identities and SSH keys cannot carry a category in Proton, and the CLI cannot set a card's brand. |

Proton updates are intentionally unavailable: the supported CLI accepts update
values in process arguments rather than a safe stdin payload. A password or
TOTP seed must not enter a process listing to make an Edit button work. Keeper's
SDK does not expose a documented recoverable archive operation, so its Delete
API is not substituted for the product's Archive action.

For Proton Pass, the operator installs the supported `pass-cli` binary and sets
`OPENGENI_PROTON_PASS_CLI_PATH` to its absolute path in both API and worker
environments. The adapter checks the version; Opengeni does not download or
redistribute the binary automatically. No configured binary means Proton Pass
is unavailable in that deployment, not that the user's token is wrong.

### Bitwarden and Vaultwarden

Bitwarden needs nothing installed. Opengeni talks to the server's client API
the way the official apps do and decrypts items itself:

- **Setup** takes the server address, the account's personal API key
  (Settings, Security, Keys, View API key: a `user.…` client ID and its
  secret) and the master password. The master password opens the account's
  user key once and is then discarded. Opengeni stores, encrypted, the API key,
  the server's API and identity addresses and the user key. Changing the master
  password later keeps working; rotating the account's encryption key needs a
  reconnect. An organization API key is refused: it cannot read a vault.
- **Vaults** are My vault and every organization collection the account can
  open. A collection shared read-only refuses writes; one that hides passwords
  refuses concealed values, one-time passwords and attachments.
- **Client version.** Every request declares the Bitwarden client version
  Opengeni writes like (`Bitwarden-Client-Version`). Servers hide item types
  newer than the declared client from it: without the header Bitwarden and
  Vaultwarden leave SSH keys out of every sync (Vaultwarden also logs an
  error for each request).
- **Values** are never cached. Each read asks the server for the item and
  decrypts only the requested fields. Listing uses one encrypted sync per
  attempt. Access tokens are reused per process until shortly before they
  expire, because servers rate-limit logins.
- **Item types.** Logins, secure notes, cards, identities and SSH keys read as
  the Opengeni types of the same name, with the type's standard fields (see
  [Item types](#item-types)) followed by notes, custom fields and
  attachments. Concealed Bitwarden values stay concealed. Linked custom
  fields hold no value of their own and are not listed.
- **Writes** create every type, update any item's name, notes, custom fields
  and the type's own fields, and add, replace and remove attachments.
  Bitwarden has no API-key or file item, so those are created as secure
  notes: an API key's fields become custom fields with the same names
  (hidden when concealed), files become attachments named like their field,
  and the `opengeni.type` field keeps the type and category, so they read
  back as the API key or file they were. An attachment is replaced
  by uploading the new file first and then removing the old one. A new field
  named like an empty built-in one (for example `security code` on a card)
  fills it. Every update starts from the item's current encrypted copy and
  sends back what it does not change as the same ciphertext, so passkeys,
  attachments, password history, website match rules, linked fields, folder,
  favorite and master-password re-prompt survive; a changed password is added
  to the password history. The update names the revision it started from, and
  the server refuses it if the item changed in between. An item keeps its
  owner: an organization item stays in its organization and collections, and
  a new item in a collection is created there under the organization's key.
  An SSH key is created and changed from here like any other item; Opengeni
  derives its public key and fingerprint, which Bitwarden's apps expect next
  to the private key. An item's Bitwarden type cannot change: save it as a
  new item instead.
- **Archive.** Where the server offers Bitwarden's Archive (Vaultwarden 1.37
  and later, Bitwarden with the Archive feature) and the account has premium
  (every Vaultwarden account does), Opengeni's Archive uses it, and the vault
  reports `archiveKind: "archive"`. Otherwise items move to Trash, where they
  can be restored, and the vault reports `archiveKind: "trash"`. Archived
  items stay in the mirror with `archivedAt` set; list them with
  `includeArchived=true`. Updating an archived item keeps it archived.
- **Archive is per person.** Bitwarden keeps archive state for each account,
  not for the item: archiving hides an item only for the account that did it.
  Opengeni shows the connected account's own view, because that is what
  agents get. An item a person archived in their own Bitwarden still shows as
  active here, and an item archived through Opengeni stays active for
  everyone else who shares it. To retire a shared item for agents, archive it
  in Opengeni (or signed in as the connected account), or remove it from the
  collections shared with that account. Opengeni cannot see, and does not
  guess, what other accounts archived.
- **Changes made elsewhere.** A password changed, moved or withdrawn in
  Bitwarden takes effect within 30 seconds: until then the item's encrypted
  answer may be reused from memory, so a chat with thousands of commands asks
  for it at most every 30 seconds. A change made through Opengeni takes effect
  on the next call, also through another linked vault that holds the same item,
  and so does losing access to the vault or the connection
  in Opengeni, which is checked on every use. Rotating the API key alone does
  not end a sign-in the server has already granted (up to two hours on
  Vaultwarden); disconnect the vault in Opengeni to stop it at once, or
  also sign out all sessions in Bitwarden to stop it within 30 seconds. Names and fields follow the
  [freshness rules](#freshness-three-different-things): a cheap revision check
  refreshes them when browsing or searching after ten minutes, after two
  minutes when a reference finds nothing, and at once on Refresh.
- **Self-hosted servers** on a private network address need their exact hosts in
  `OPENGENI_INTEGRATIONS_PRIVATE_NETWORK_ALLOWED_HOSTS` in both API and
  worker; see [private destinations](workspace-integrations.md#trusted-private-network-destinations).
  Every request remains DNS-pinned. The broader
  `OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS=true` also works but opens
  all private destinations. The
  server's `/api/config` may name API and identity hosts only on the same
  site as the address entered.

Give agents an account of their own: they can use everything the connected
account can open. Invite that account to an organization, share only the
collections agents need with it, and connect it, not a person's account. A
collection shared with "hide passwords" lets agents use usernames but not
passwords or one-time passwords; read-only collections refuse writes; and
items or fields marked "ask me each time" in Opengeni need the owner's
approval on every use (see [Approval for each use](secrets.md#approval-for-each-use)).
Removing the account from a collection takes effect at the next refresh;
values from it stop resolving at once.

Not supported yet, and why:

- **Bitwarden Secrets Manager** (machine accounts and access tokens) is a
  separate product with its own API and data model. It would be a separate
  provider; this one covers Password Manager accounts.
- **Accounts without a master password** (single sign-on with trusted devices
  or Key Connector) cannot be opened with an API key, because the user key is
  never derivable from a password.
- **Accounts on Bitwarden's newer XChaCha20 key format** are refused at setup
  with a clear message. Servers and clients have not rolled it out widely, and
  supporting it needs a vetted XChaCha20-Poly1305 implementation.
- **Keeping the unlocked vault on a person's own machine**, with Opengeni
  asking that machine for each value, would avoid giving Opengeni the master
  password once. It needs a local agent that stays unlocked and online, so it
  is left for a later provider; a dedicated agent account shared through
  collections covers unattended agents today.
- **Push updates** from the server's notification hub would show changes made
  elsewhere within seconds instead of minutes. They need a long-lived socket
  per connection; values are at most 30 seconds old, so only names and new
  items wait for the next refresh.
- **Bitwarden cloud attachments** go to the blob storage address the server
  hands out, as the official clients do; self-hosted servers and Vaultwarden
  take the upload themselves.

### 1Password

A 1Password service account with write access to a vault creates items of
every category (see [Item types](#item-types)): logins, API Credentials,
secure notes, Documents (Opengeni file items), credit cards, identities and
SSH keys, and the other categories through their type and category, such as
an `api_key` with category `database` for a Database item. It adds, replaces
and removes file fields on any item. A Document's file is always its field
`file`; other file fields are named like their field. A Document keeps its
file: replace it, or archive the item. Archive is 1Password's own Archive,
which everyone with the vault shares; archived items stay in the mirror with
`archivedAt` set (1Password does not report when an item was archived, so its
last change time stands in) and are listed with `includeArchived=true`.
Passkeys cannot be created by service accounts.

## Cloud secret stores

AWS Secrets Manager, Azure Key Vault and Google Secret Manager connect like
any other provider (Settings › Secrets › Connect, or
`POST /v1/workspaces/<id>/vault-providers/connections`), with only the names of
the stores and no credential:

```json
{ "ownership": "workspace", "credentials": { "provider": "azurekeyvault", "vaults": ["contoso-prod-kv"] } }
```

`awssecretsmanager` takes `regions`, `azurekeyvault` key vault names in
`vaults`, and `gcpsecretmanager` project IDs in `projects`. Every request
authenticates as the [cloud identity](credentials.md#cloud-identities) of the
connection's workspace, issued the same way agent commands get it: the AWS
role, the Azure identity (token for `https://vault.azure.net`) or the GCP
identity. Saving the connection lists each store once: it succeeds when at
least one store answers, and a missing identity or permission shows up then,
with the cloud's own words and what to grant. A store that failed reports its
error when it is next listed or read. Cloud secret stores connect for a
workspace or the organization, never as one person's connection, because
they read with the workspace's identity.

Each store is linked as a read-only vault and follows the ordinary
availability controls, so an admin can give one key vault to some workspaces
and not others. A vault linked into another workspace still reads as the
connection's workspace identity, so the per-workspace boundary is the link:
every workspace a store is linked into reads what that identity can read.
Changing the identity of a workspace whose organization store others use
takes an organization owner or admin. Opengeni mirrors secret names only; values
are read from the cloud when a `{{secret:<vault>/<secret>/value}}` reference
resolves, never copied. Opengeni never writes, rotates or deletes cloud
secrets: change them in the cloud.

Permissions the identity needs, on exactly the stores and secrets agents may
read:

- AWS: `secretsmanager:ListSecrets` (account-wide in IAM) and
  `secretsmanager:GetSecretValue` on the secrets' ARNs, plus `kms:Decrypt` on
  a customer-managed key that encrypts them. A binary secret
  (`SecretBinary`) resolves to its base64 text.
- Azure: Key Vault Secrets User on the key vault (RBAC permission model).
  Certificate-backed and disabled secrets are not listed.
- GCP: Secret Manager Secret Accessor (`roles/secretmanager.secretAccessor`)
  and Secret Manager Viewer (`roles/secretmanager.viewer`) on the project or
  the secrets. Viewer is required: Opengeni lists the secret names to check
  the connection and to resolve references. The latest version is read; a
  payload that is not UTF-8 text resolves to its base64 text.

A store the identity cannot list or read reports `provider_permission_denied`
with the cloud's message; a workspace without the cloud's identity reports
which identity to set.

## When an operation is not available

A connected vault that accepts no writes at all (a read-only link, a
read-only share) refuses every change with `vault_read_only`. A writable
vault that cannot do one particular thing (an item type the provider has no
place for, files where the provider cannot store them, one-time passwords a
provider does not take) refuses with `vault_operation_unsupported`; its
`details` name the `operation` and, for item types, the `allowedItemTypes`.
Neither is retried by Opengeni.

## Item and field names

When two items of a vault, or two fields of an item, share a name, the later
one is numbered: `pin`, `pin (2)`. Once mirrored, an item or field keeps its
name for as long as the provider lists it and it is not renamed there, matched
by the provider's id (`upsert_provider_vault_items`). Reordering, deleting or
adding same-named fields in the provider therefore does not move a reference
to another field:

- A new field whose name is taken, or that shares its name with mirrored
  fields, takes the number above the highest one in use, up to 999. A title that itself
  ends in a number, such as `Key (3)`, keeps it unless a mirrored field of
  that name has the same or a higher number.
- A deleted field's name is not given to a remaining field; a reference to it
  fails as not found. Only existing fields are remembered: once the
  highest-numbered or only field of a name is gone, a new field can take that
  name again. Titles such as `Key (2)` next to `Key` are an exception, below.
- A field whose title changes only in its own number, such as `Tax (2022)` to
  `Tax (2023)`, is renamed like any other.
- A reference to an item without a field, and its one-time code
  (`Item/otp`), stay on their field when same-named fields of one kind are
  reordered. When that field is deleted, they follow the item's next one.

Numbers from 2 to 999 can be a duplicate's or part of a title, and the listing
does not tell them apart. Two things follow:

- A field keeps its mirrored name when it is retitled from `Key (2)` to `Key`,
  or from `Key` to `Key (2)` while another one is titled `Key`, or when such
  fields trade numbers.
- A field titled `Key (2)` that is mirrored under another name of that family,
  such as `Key` or `Key (3)`, takes the name `Key (2)` once `Key` or a lower
  number is no longer listed. Deleting or just reordering duplicates can cause
  that. A reference to a deleted duplicate, or to another of these fields, can
  then read this field, and its old name can go to another field, new or
  existing.

When an item or field of a hosted vault is changed, a field id decides which
field is meant, and the name is used only when no field has that id.

When a save removes a field and adds one with its name, in any order, the added
one is a new field. In a hosted vault the same holds for a field renamed by id;
a connected vault refuses that, so save the rename first. Where a provider
cannot do it in one save, or a field would be renamed to a name the save also
adds, the save is refused and nothing changes. Bitwarden also refuses it when
another listed custom field with the same label would take the old field's
place.

A built-in place keeps its own kind. Removing a username, or notes in
Bitwarden, and adding the same name back as `concealed` or `totp` puts the
value back there, where it is readable `text`. Give a secret a name of its own.

A save to a connected vault stores every change or refuses all of them before
anything is written. With `provider_conflict`:

- A new name together with a new value is stored for a 1Password field and for
  a custom field in Keeper or Bitwarden. A built-in place (a login's username
  or password, a card's number, the notes) has the password manager's own
  name, so renaming it is refused; changing only letter case is accepted and
  keeps that name. Keeper and Bitwarden know a custom field by its name, so it
  gets a new id when renamed.
- A replaced file keeps the name it has in the provider, whatever the uploaded
  file is called, unless the save renames the field.
- When one save changes a field more than once, the last change counts.
- Keeper stores a card's expiry as one date. A month that is not 1 to 12, or a
  year that is not two or four digits, is refused. Sending back the part Keeper
  already has is always accepted.
- Every URL field of a Keeper record is one of its websites. Taking a website
  off the list is refused when a URL field with a name of its own holds it;
  change or remove that field instead. Keeper lists websites in the order of
  the record's fields, so a new order it would not keep is refused too. When
  the save also adds or removes a website, the list can come back in another
  order.
- `opengeni.type` is reserved (see [Item types](#item-types)).

With `vault_operation_unsupported`, and `details.operation` naming the part:
an expiry date (`expiresAt`), and a `primaryFieldName` when the item is certain
to have another primary field. That is so when the item has, or gets, the usual
field of its type, such as a login's password, or when the save changes no
field's name or kind and adds or removes none. Only Opengeni vaults store these
choices. In other saves the provider's own listing decides, as when a new item
has no password, the primary field is renamed, or `password` is added beside a
primary field called `password (2)`: the save goes through, and
`primaryFieldId` in the response is the field a reference without a field
reads, which can differ from the one asked for.

PostgreSQL cannot store the NUL character or half of an emoji. Where a
provider sends one, the mirrored name, website or passkey user name shows `�`
instead, and names are never cut through an emoji. An item or field whose
provider id contains one is listed, but reading it reports it as not found.
The rest of the vault syncs as usual.

Otherwise this is as good as the provider's field ids:

- Keeper, Proton Pass and Bitwarden have no ids for custom fields. Their
  adapters derive one from the label and its occurrence, so fields that share
  a label there are still told apart by their order.
- 1Password fields have ids. In the rare item where two fields have the same
  id, their section is added to tell them apart, so when one of them is
  deleted or gets another id, the other one can be mirrored as a new field.
- Replacing a file can give it a new id in the provider. Among files that
  share a name, it can then get a new number.

Three limits do not depend on ids. They only concern very long titles, where
numbering has to shorten the title:

- Over about 110 characters (counting each of these as two) with five or more
  emoji, or accents stored as a letter plus a combining mark, the fields can
  still trade names when they are reordered, because the adapters and the
  database count these differently when they shorten a name.
- Over about 108 characters with a title that itself ends in a number, a new
  field with that title can take the name of any deleted one, not only of the
  highest-numbered. A remaining field never takes it.
- Over 108 characters, including a duplicate's number, a field whose title
  changes only in a number at its end keeps its mirrored name.

## Switching providers

A reference names an item and a field, so it keeps working after a move when
the destination keeps the names. One difference between providers is
bridged: the main secret of an API key is named `credential` in 1Password,
`password` in Bitwarden logins and other places, and `value` in hosted
vaults. When a reference names one of these three and the item it found has
no field with that name, it resolves to the item's single concealed field
among the other two. Nothing else is guessed: an item with two of them, or a
differently named field, still fails with a missing field, naming the item. So
does an item of a connected vault that still has a numbered field of that name,
such as `password (2)`: there the named field was deleted.

Standard fields of cards, identities and SSH keys have fixed names in every
vault (see [Item types](#item-types)), so a moved item keeps them. A reference
written with another password manager's name for one of them, such as
`{{secret:Vault/Card/verification number}}` for a card whose field is
`security code`, resolves to that field when the exact name finds nothing.
Only names in the same group stand in for each other, and the exact name
always wins.

## Connection lifecycle

Use Vaults' Connect action or `vaultsApi(client, workspaceId)` from
`@opengeni/sdk`. Existing 1Password setup methods remain unchanged. New sources
use `installVaultProvider` with explicit ownership and write-only credentials:

```ts
import { vaultsApi } from "@opengeni/sdk";

const vaults = vaultsApi(client, workspaceId);
const connection = await vaults.installVaultProvider({
  ownership: "user",
  label: "Product account",
  credentials: {
    provider: "external",
    endpoint: process.env.PRODUCT_VAULT_ENDPOINT!,
    signingSecret: process.env.PRODUCT_VAULT_SIGNING_SECRET!,
  },
});
// This code belongs on your server, never in browser code or model context.
```

Setup credentials are provider-specific:

- `external`: `endpoint` and `signingSecret`.
- `bitwarden`: `serverUrl`, `clientId`, `clientSecret` and `masterPassword`
  (used once, never stored).
- `protonpass`: `token` (a scoped personal access token, not the account password).
- `keeper`: `oneTimeToken`, optionally its region `hostname`.

An Only-me connection can back only its owner's Only-me vaults. Shared
workspace and organization connections retain their corresponding ownership;
organization setup requires the organization's owner or an admin
(or a credential holding `account:admin`). Setup and reconnect use the
existing `connections:write` and `secrets:write` gates and current ownership
checks. Authorized agent attempts can manage shared connections through the
same gates; Only-me setup still requires the verified personal-owner principal.

Setup reserves a connection identity before contacting upstream. Keeper's
successful token binding is saved encrypted immediately; the bootstrap token
is not retained as the runtime credential. If verification or listing fails
after credentials were saved, the response is `202` with
`discoveryPending: true`. The connection is shown as pending rather than
forcing another bootstrap. Call `verifyVaultProviderConnection(connectionId)`
to continue with the saved credentials. Pending initial connections cannot
resolve values or be linked. A pending reconnect preserves the previously
working credential until the new one has been checked.

`getVaultProviderCatalog()` adds deployment availability for every provider,
including when no connections exist yet. Use it to disable unsupported setup
choices before collecting credentials. `listVaultProviderConnections()` is
metadata-only and includes 1Password. It does not resolve item values or
refresh the providers. `listProviderVaults()`
contacts the connection to discover its available vaults. Link the chosen
vaults with `linkProviderVault()`; each link keeps the existing availability
controls. A reconnect refuses an unexpected upstream account change.

Disconnecting removes local links and revokes stored access. It never deletes
a password-manager vault, account or item.

A connection belongs to the workspace it was added in. Deleting that workspace
removes the connection, every vault linked through it, including Only-me vaults,
and Opengeni's copy of their item lists. Nothing changes in the password
manager. To use the vault again, connect it from another workspace.

## Freshness: three different things

1. **Opengeni's inventory:** names and fields mirrored for search and browsing.
2. **The provider's inventory:** live upstream data, or a bridge's synchronized
   local cache. A local cache check is not an upstream sync.
3. **Resolved values:** fetched when references execute; an adapter may keep a
   short, attempt-scoped value cache. They are not copied to the metadata mirror.

Automatic metadata refresh is usage-driven, not a continuous background sync.
The normal thresholds are ten minutes for browsing/search and two minutes
after a reference misses. Explicit Refresh also invalidates value caches
across API and worker processes. It does not replay a dispatched command or
ignore a rate-limit retry time.

Freshness reports distinguish `lastCheckedAt` from `sourceSyncedAt`, and
`live`, `cache` or `unknown` source data. Stale/refreshing/unavailable states
must not be rendered as a healthy empty vault. An expired token, locked
bridge, partial traversal or provider outage keeps the previous mirror and
reports the failure. Search returns `complete: false` when a relevant source
cannot be checked. It does not manufacture a missing-secret question from
that failure. An explicitly named healthy vault can still be used when an
unrelated provider is unavailable.
A miss checks the connected vaults that could change the answer: every
connected vault at or above the priority tier that matched (task, Only me,
workspace, organization). A hosted workspace item without a one-time password
therefore does not stop an Only-me connected vault from being refreshed, and
an outage in a lower-priority vault does not hide a miss decided above it.

Provider pages are bounded and checked for duplicate IDs, repeating cursors,
snapshot changes and excessive counts. Only a full consistent traversal may
remove absent mirror rows: multiple pages must carry one stable non-null
snapshot. The native limit remains 2,000 items per vault; the first 2,000 of a
larger inventory are never certified as complete.
Overlapping syncs settle the mirror, capabilities, status and freshness
atomically against the cache epoch captured before provider I/O. Once one
check settles, a late result from the same epoch is superseded and cannot
overwrite it, even with a failure or an unchanged listing. This is
first-settlement-wins, not ordering of opaque provider versions; a later
deliberate sync checks the provider again.

## Moving and copying

Copying requires the destination to support the item's type and fields.
A connected destination does not get the item's expiry date or chosen primary
field; those stay with the original.
A passkey item only moves, and only to a vault that
[saves passkeys](#saving-passkeys-in-a-password-manager).
A login that holds a passkey moves together with it, to another such vault: both
are saved in one write, and the original is archived only after the passkey has
been read back. Any other vault refuses the move before anything is copied,
Opengeni's own included, since they keep passkeys as items of their own. A copy
leaves the passkey on the original. Opengeni can't see a passkey on a 1Password
login, so a move leaves it on the archived original.
Moving also requires recoverable removal at the source. These operations
are not a transaction across providers. For a versioned connected source,
Opengeni first checks that its synced field list matches the provider's current
item version; otherwise nothing is moved, and the vault must be synced before
trying again. It checks the version again after saving the copy, before
archiving the original. A changed version or failed recheck
keeps the original and reports `saved: true`, `sourceArchived: false`; compare
the two items rather than repeat the move. Providers without item versions
cannot offer this check, and an edit after the final check remains a race
because the archive operation is not conditional. The original is recoverable
in its provider's archive or Trash. These checks are not an atomic read and
depend on the provider reporting fresh versions for every field change.

## A product that owns its users' passwords

Implement the remote vault protocol rather than returning stored passwords
through the run-credential callback. The remote endpoint may expose multiple
vaults. It returns metadata for listing, values only for requested fields,
and only the write operations it can actually honor.

The signed request carries the native account, workspace, connection and
acting subject, plus available attempt or Site context. Verify the signature
over the exact raw body, then map those identities to your own tenant and user
and authorize every operation. A valid signature is not permission to read
any tenant's vault. Metadata inventories have a fixed sharing scope per
connection; use separate user-owned connections for different users' stores.
Never combine user-dependent results in one shared metadata mirror.

Keep the endpoint and signing key server-side. Production endpoints require
HTTPS, pinned outbound DNS, bounded requests and responses, and no redirects.
Private targets require an explicit operator policy, not an agent-provided URL.
Do not blindly retry a timed-out write: the provider may have completed it.
Use operation identity and durable idempotency/reconciliation at the host.
The receiver deduplicates repeated mutation keys, not separate user or agent
save requests. Ordinary new save requests currently get new keys; after an
unknown outcome, inspect the vault before issuing another save. This is not
an exactly-once guarantee across separate API calls.

Connection managers with the existing connection and secret write permissions
may replace remote endpoints and signing keys. A receiver's account ID is
self-reported continuity metadata, not independent proof of who operates the
endpoint. Treat connection-management authority as authority to choose the
service that receives writes and supplies values.

### Implement the receiver

The server-only `@opengeni/sdk/external-vault-receiver` subpath supplies
`createExternalVaultReceiver`. It verifies raw-body signatures, signs responses,
rejects replayed requests, projects metadata without values, and
claims writes through your durable idempotency store. Do not implement a
second signature format or import this helper into browser code.

Provide three pieces:

- `resolveConnection(connectionId)` loads the signing keys and fixed host
  tenant/inventory for that connection. Bind the native `accountId` and
  `connectionWorkspaceId` as well; do not select a tenant from unchecked
  request metadata.
- `authorize({ connection, authority, operation })` maps the verified native
  person to your user and checks current access for this operation. Return
  `null` to deny it. Inventory handlers intentionally receive only the fixed
  connection scope, not that person's principal.
- `handlers` implement `describe`, `listVaults`, `listItems` and `readFields`,
  with optional `refresh`, `writeItem` and `archiveItem`. Return bounded pages
  and explicit capabilities. Use `ExternalVaultReceiverError` for safe,
  structured refusals; raw backend errors are not sent to Opengeni.

`writeItem` names each field it changes by `externalFieldId`. On an update, a
field without one is new: add it, or refuse with `provider_conflict` when the
item already has a field of that name. Do not change the field that has the
name. Compare a changed field's name without the numbers at its end, because
Opengeni can know a field you list as `pin` as `pin (2)`.

For a multi-page inventory, return the same non-null snapshot token on every
page and keep the traversal consistent with that snapshot. A single page may
omit it. Un-snapshotted multi-page discovery remains enumerable, but Opengeni
refuses to replace its mirror from it and reports an incomplete inventory.

Mount `receiver.fetch(request)` in your server route, or pass the untouched
body and headers to `receiver.handle`. Choose a durable implementation of
`ExternalVaultReceiverStore`: its replay and mutation claims must be atomic
across all replicas. `createInMemoryExternalVaultReceiverStore` is for local
tests only, not production writes.

If your receiver needs the new native connection ID before accepting its
first request, use the pending setup flow: `installVaultProvider` saves the
encrypted key and returns the ID with `discoveryPending: true`; register that
ID against your fixed host tenant/user, then call
`verifyVaultProviderConnection`. Do not solve registration by accepting every
unknown connection into one shared tenant.

The source-level receiver examples and tests live in
`packages/sdk/test/external-vault-receiver.test.ts`.

The native secret ask card saves to hosted vaults, or for Only me to the
connected vault the person chose for new secrets
([Where new secrets go](secrets.md#agent-tools)). A host can collect a secret
in its own UI and then expose the resulting item through its vault provider.
An answer written to a connected vault takes no part in Opengeni's
transaction.

## Renewable run credentials stay separate

The [credential-provider callback](workspace-integrations.md) mints and renews
credentials for a specific session or attempt. It also carries transport
bindings such as Git authentication and MCP authorization headers. A stored
vault item may contain a token, and references can supply an environment
variable or a file, but this does not replace provisioning, expiry, renewal,
reconnect or cleanup. Keep that lifecycle when the host needs it; use vaults
for discoverable stored items. Neither mechanism grants authority beyond the
acting native caller.
