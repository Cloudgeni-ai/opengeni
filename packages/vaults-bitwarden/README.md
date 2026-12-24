# `@opengeni/vaults-bitwarden`

The Bitwarden provider for Opengeni vaults. It implements `VaultProvider`
from `@opengeni/vaults` against the Bitwarden client API, so it works with
Bitwarden Cloud (US and EU), self-hosted Bitwarden and Vaultwarden. There is
no CLI, bridge or helper process: the adapter signs in with the account's
personal API key and decrypts items itself.

The API and the worker load it with a dynamic `import()`.

## Connecting

A customer gives Opengeni a dedicated Bitwarden account (one per use is
best) and decides what it sees with ordinary Bitwarden sharing: the
account's own items ("My vault") and the organization collections it is a
member of. Setup takes four values:

- the server address (`https://vault.bitwarden.com`, `https://vault.bitwarden.eu`
  or a self-hosted one),
- the personal API key's `client_id` (`user.…`) and `client_secret`
  (Settings, Security, Keys, View API key),
- the account's master password, used once.

```ts
const bitwarden = await import("@opengeni/vaults-bitwarden");
const { credentials, accountName } = await bitwarden.connectBitwarden(
  { serverUrl, clientId, clientSecret, masterPassword },
  { fetch },
);
// Store `credentials` encrypted. They hold the API key, the server's
// addresses and the account's user key, never the master password.
const provider = bitwarden.createBitwardenVaultProvider({ credentials, fetch });
```

Setup reads the server's `/api/config`, refuses API or identity addresses on
another site (so the API key only goes to the server the customer entered),
signs in with the API key, reads the account's key settings, derives the
master key (PBKDF2 or Argon2id) and opens the account's user key with it.
The master password and master key are dropped right after. An organization
API key is refused with a message that names the personal one.

## Vaults and items

- **Vaults.** "My vault" (`externalVaultId` `personal`) and one vault per
  collection the account can open, read-only when the collection is. A
  member whose organization membership is not confirmed yet sees My vault
  only, and listing a collection there says an owner must confirm it.
- **Items.** Logins and secure notes, with cards, identities and SSH keys
  listed by their fields. Built-in fields (username, password, one-time
  password and so on), notes, text, hidden and boolean custom fields, and
  attachments (read as files). Item keys and organization keys are handled.
  A hide-passwords collection lets the account use an item's plain fields
  but refuses its concealed fields, one-time passwords and files.
- **Writes.** Creates logins and notes in My vault or a writable collection,
  patches fields, and moves items to Bitwarden's trash (restorable there).
  Updates carry the revision they were read at, so a write that raced
  another client is `provider_conflict`, not a silent overwrite.

## Freshness and caching

The server's answers are reused in this process's memory, still encrypted;
every read decrypts with the key loaded for that use, and no decrypted value
or key is stored. They are kept apart per connection, workspace and person, and
callers that ask at the same time share one request.

- **An item** is asked for again after 30 seconds, so a password changed,
  moved or withdrawn in Bitwarden stops being used within that time. A write
  through this provider, or a mirror check anywhere (`cacheEpoch`), takes
  effect at once. A failed read is never reused, and a refused sign-in drops
  everything the connection had read. Passkeys and writes always read the item
  live.
- **The vault** (`/sync`) is reused for at most five minutes, and only while
  the account's change time (`/accounts/revision-date`) stands, so refreshing
  twenty linked vaults downloads the account once. A forced refresh reuses only
  a download from the last five seconds, with the same check.

Each vault's change token is a hash of its items' ids and revision dates, so
the metadata mirror updates only when something changed. The adapter has no
request limit per turn: neither server publishes one for reads, and reuse
bounds the requests by time instead of by commands. Access tokens are reused
per API key until shortly before they expire, since sign-in is the rate-limited
call; a token the server stops accepting is replaced once.

The server's refusals are remembered per connection too, so commands that keep
failing don't use up its limits for other connections:

- **A refused sign-in** is answered from memory for 30 seconds, and so is a new
  token the server rejects.
- **A 429** stops every request until its `Retry-After` has passed (one minute
  without one, at most an hour). What is left of it counts down in the error.
  Answers read before it are still used for their time.
- **Connecting again** in Opengeni asks the server at once, and clears both in
  every process: they are kept for one version of the connection
  (`connectionState`).
- **Verifying the connection** also asks the server every time, and a good
  answer clears both in that process.

An outage or a missing item is asked for again at each use.

## Errors

Server answers map to the shared `VaultProviderError` codes: a refused API
key or master password is `provider_auth_invalid`, a signed-out session
`provider_auth_expired`, 429 `provider_rate_limited` with the server's retry
time, and a write `provider_outcome_unknown` when it ended in a 5xx, without an
answer, or with one that can't be read or is too large. A user key that no
longer opens the account (its encryption key was rotated) asks for a
reconnect. Accounts on Bitwarden's newer XChaCha20 key format are not
supported yet and say so.

## Tests

`test/fake-server.ts` is a wire-level fake of the client API that stores
ciphers encrypted the way clients write them; `test/provider.test.ts` runs
the shared provider contract and the Bitwarden specifics against it. The
contract also runs against a real account behind `OPENGENI_BITWARDEN_LIVE=1`
(`test/live.test.ts` lists the variables). Use a dedicated test account.
