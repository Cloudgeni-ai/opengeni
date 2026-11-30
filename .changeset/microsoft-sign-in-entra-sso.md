---
"@opengeni/contracts": patch
"@opengeni/api-router": patch
"@opengeni/db": patch
"@opengeni/sdk": patch
"@opengeni/react": patch
---

Sign in with Microsoft, and Microsoft Entra ID single sign-on for organizations. "Continue with Microsoft" works for work, school and personal Microsoft accounts. In Organization settings > Security & data, an owner or admin connects the organization's Entra tenant (admin consent, no DNS step: domains come from Entra), picks the covered domains and turns single sign-on on; people at those domains then join as members when they sign in with Microsoft. Owners can turn on Require SSO, which ends other sign-ins for those domains and keeps the owner's password and passkey for emergencies. Microsoft re-checks each SSO person about daily; a person disabled in Entra is signed out, their MCP agents disconnected and their API keys paused. `ManagedSignInProvider` gains `"microsoft"`, and managed auth errors gain `sso_required`. See docs/entra-sso.md.
