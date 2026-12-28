# Plans, credits and usage allowances: rules

Read this before you change this area. Background: `docs/subscription-plans.md`, `docs/billing-origin.md` and `docs/usage-allowances.md`.

## Rules

- Organization subscription plan accounting is additive and inert without a plan row.
  Keep every credit debit/refund under the existing account advisory lock and stamp
  settlement time after locking; plan expiry must not remove unrelated promotional
  funding. New Free monthly grants use the signup model policy and explicit scoped
  allocations; Pro/Max and legacy unrestricted periods keep general accounting.
  Signup receipts after 0845 carry zero money but retain Free eligibility;
  legacy bonus switches must not disable this witness or re-enable money grants.
  Seat checks reuse the organization membership fence. Runtime catalog
  writes are migration-owner-only. See `docs/subscription-plans.md` for worker seams.
- Connected subscriptions are app-origin only: API/SDK work never borrows one
  merely because the account has a paid plan. Keep the origin check at edge,
  scheduled/goal admission and between calls; children inherit it. Own API keys
  are separate, and a zero configured fee means no fee debit or paid-credit
  refusal. Preserve existing internal legacy funding terms. See `docs/billing-origin.md`.
- Usage allowances are organization-owned workspace ceilings and workspace-admin
  member ceilings, never agent-editable funding. Count each actual credit debit
  atomically with its ledger insert and attribute it to the frozen initiating
  human, not the session creator. Admission reads counters; post-call stopping
  permits overshoot without reservations. Enable new writes only after the
  complete fleet supports enforcement. See `docs/usage-allowances.md`.
