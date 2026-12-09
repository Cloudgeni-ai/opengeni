---
"@opengeni/db": minor
"@opengeni/react": minor
---

An organization admin can now make another person an admin: invite someone as an admin, change a member's role to admin, and revoke a pending admin invitation. Before, an admin could invite and manage members only, so every new admin needed an owner. Making someone an owner stays owner-only, and an admin still cannot change, suspend or remove another admin or an owner, so only an owner can take the admin role away again; the web app says so when an admin picks Admin for someone. An admin's invitation is also refused while an unexpired owner invitation for the same person is pending, because a new invitation replaces the pending ones; before, an admin's member invitation could cancel a pending owner invitation. Migration 1945 (rolling) changes the rule in the database, which is where it is decided for the web app, API keys and agents acting as a person alike. `organizationMemberCapabilities`, `canInviteOrganizationRole` and `canRevokeOrganizationInvitation` in `@opengeni/react` follow the new rule.
