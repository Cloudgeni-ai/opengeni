import type { Permission } from "./permissions";

/**
 * What an external user gets in a workspace when nobody chose permissions for
 * them: conversation use only, no administration. The API grants exactly this
 * on a user's first request, and the SDK uses it for people it adds.
 *
 * `holdsUnchosenExternalDefaults` (`packages/core/src/access/turn-person.ts`)
 * reads a membership holding exactly one of these two lists as "not chosen for
 * this person". Before changing either list, read that rule: people added
 * earlier keep the list as it was then.
 */
export const EXTERNAL_CONVERSATION_PERMISSIONS = [
  "workspace:read",
  "sessions:create",
  "sessions:read",
  "sessions:control",
  "files:upload",
  "files:read",
  "mcp_servers:attach",
] as const satisfies readonly Permission[];

/**
 * The same plus `connections:personal`: connect and manage one's own accounts
 * (for example Gmail) from the chat, turn on a reviewed OAuth integration for
 * personal accounts, and use it in one's own chats.
 */
export const EXTERNAL_PERSONAL_SETUP_PERMISSIONS = [
  ...EXTERNAL_CONVERSATION_PERMISSIONS,
  "connections:personal",
] as const satisfies readonly Permission[];
