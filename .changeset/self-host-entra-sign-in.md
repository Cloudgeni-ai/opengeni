---
"@opengeni/config": minor
"@opengeni/api-router": patch
---

Two settings for Microsoft sign-in on your own deployment. `OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID` chooses which Microsoft accounts may sign in: `common` (the default, any work, school or personal account), `organizations` (no personal accounts), or one Entra tenant ID. With a tenant ID, sign-in uses that tenant's Microsoft endpoints, a token from any other tenant is refused, and organizations can connect only that tenant for single sign-on; a single-tenant app registration needs it. `OPENGENI_ENTRA_SSO_AVAILABILITY=all_organizations` lets every organization's admins connect Entra ID single sign-on without a plan row; the default, `enterprise_plan`, keeps it to organizations on the Enterprise plan. Both are validated at startup, and defaults are unchanged.
