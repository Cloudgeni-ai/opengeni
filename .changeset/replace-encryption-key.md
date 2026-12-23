---
"@opengeni/config": minor
"@opengeni/core": minor
"@opengeni/db": minor
"@opengeni/interaction": minor
"@opengeni/vaults": minor
---

An operator can replace `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY` without losing stored credentials. While `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY_PREVIOUS` is set, stored values are read with either key and written with the current one. `bun run db:replace-encryption-key` writes the stored values again under the current key, and its `--check` says when the old key can be removed. Hosts that read stored values pass `environmentsEncryptionKeyring(settings)` where they passed `environmentsEncryptionKeyBytes(settings)`; one key alone still works. See "Replacing the encryption key" in `docs/deployment.md`.
