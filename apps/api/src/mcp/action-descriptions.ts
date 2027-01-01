import type { ActionCatalogEntry } from "@opengeni/contracts/app-actions";

/*
 * Plain-language descriptions for catalog actions, so an agent searching the
 * catalog can tell what an action does and explain it to the person in the
 * words the app uses. They cover the Models and subscription settings
 * (subscription accounts, sharing, models, usage and resets) and tool
 * approvals; a test keeps every such action described. The Settings guide in the bundled
 * opengeni-help Skill explains what each setting means.
 */

type Rule = {
  method: string;
  /** Matched against the path with the provider and scope segments normalized. */
  pattern: RegExp;
  text: (context: { provider: string; scope: string }) => string;
};

const PROVIDERS: Record<string, string> = {
  antigravity: "Google Antigravity (Gemini)",
  codex: "Codex (ChatGPT)",
  cursor: "Cursor",
  claude: "Claude",
  claude_subscription: "Claude",
  supergrok: "SuperGrok (xAI)",
};

const RULES: Rule[] = [
  {
    method: "DELETE",
    pattern: /\/workspaces\/:workspaceId\/files\/:fileId$/,
    text: () =>
      "Delete a file or image that was published to Artifacts, with its stored copy. It can't be restored. Refused while something still uses the file (a chat it's attached to, a document, Knowledge), and for files that belong to the chat that made them, such as generated images.",
  },
  {
    method: "GET",
    pattern: /\/workspaces\/:workspaceId\/sessions$/,
    text: () =>
      'List chats. For browsing or scanning, send query {"view":"page","projection":"summary","limit":50}: compact session records without repeated effectiveTools or full agent configuration. Continue with the returned nextCursor as query.cursor, keeping the same filters. Use getSession for one chat\'s full details; omit projection only when you need full session records for the whole page.',
  },
  {
    method: "GET",
    pattern: /\/vault-providers\/connections$/,
    text: () =>
      "List connected password managers and deployment availability: 1Password, Proton Pass, Keeper, Bitwarden and external vaults. Returns connection metadata and setup status, not secret values; does not contact providers.",
  },
  {
    method: "PUT",
    pattern: /\/workspaces\/:workspaceId\/sessions\/:sessionId\/share-link$/,
    text: () =>
      "Share a chat with anyone, for example family or a friend, without adding them to a workspace: creates a read-only link to the conversation as it is now, or refreshes the existing link so it includes the newest messages. Anyone with the link can read the conversation, without signing in: each person's messages under the name the chat shows for them, and the replies; tool details, files and anything not shown in the replies are left out. Only the person who started the chat can share it. Returns the link's url to give them.",
  },
  {
    method: "GET",
    pattern: /\/workspaces\/:workspaceId\/sessions\/:sessionId\/share-link$/,
    text: () =>
      "Check whether a chat has a share link and get its url. enabled is false when share links are turned off here.",
  },
  {
    method: "DELETE",
    pattern: /\/workspaces\/:workspaceId\/sessions\/:sessionId\/share-link$/,
    text: () =>
      "Stop sharing a chat: its share link stops working at once. Sharing it again later makes a new link.",
  },
  {
    method: "GET",
    pattern: /\/workspaces\/:workspaceId\/share-links$/,
    text: () =>
      "List the chats the person has shared with a link in this workspace, with each url.",
  },
  {
    method: "POST",
    pattern: /\/workspaces\/:workspaceId\/members$/,
    text: () =>
      "Add someone who is already in the organization to a shared workspace, so they can see its shared chats and work there. A Personal workspace can't have other members. To let someone only read one chat, for example family or a friend, use createSessionShareLink instead.",
  },
  {
    method: "POST",
    pattern: /^\/v1\/organizations\/:organizationId\/invitations$/,
    text: () =>
      "Invite someone by email to join the organization, optionally into shared workspaces. They see only the workspaces they are added to, never anyone's Personal workspace. To let someone only read one chat, for example family or a friend, use createSessionShareLink instead; they need no account.",
  },
  {
    method: "PUT",
    pattern: /\/workspaces\/:workspaceId\/sessions\/:sessionId\/visibility$/,
    text: () =>
      "Choose who in this workspace can see a chat: private (only the person who started it) or workspace (every member of this workspace). It never shows the chat to anyone outside the workspace; to let someone else read it, use createSessionShareLink.",
  },
  {
    method: "POST",
    pattern: /\/vault-providers\/connections$/,
    text: () =>
      "Connect Proton Pass, Keeper Secrets Manager, Bitwarden (including Vaultwarden) or an external vault. Set ownership and provider-specific credentials; Bitwarden takes the server address, the account's personal API key and its master password, which is used once and not stored. Saved-but-pending setup returns a connection ID; register it with a remote host if needed, then verify using the saved credentials.",
  },
  {
    method: "PUT",
    pattern: /\/vault-providers\/connections\/:connectionId\/credentials$/,
    text: () =>
      "Replace a connected password manager's credentials without changing its vault links. The same upstream account must verify successfully; pending verification keeps the previously working credential. Never repeat a consumed Keeper one-time token.",
  },
  {
    method: "POST",
    pattern: /\/vault-providers\/connections\/:connectionId\/verify$/,
    text: () =>
      "Finish a pending vault connection using its already saved credentials. Checks the provider and discovers available vaults without resubmitting a Keeper bootstrap token or remote signing key.",
  },
  {
    method: "DELETE",
    pattern: /\/vault-providers\/connections\/:connectionId$/,
    text: () =>
      "Disconnect a password manager and unlink its local vault mirrors. Removes the workspace's stored access; never deletes upstream vaults or items.",
  },
  {
    method: "PATCH",
    pattern: /\/vaults\/:vaultId$/,
    text: () =>
      "Rename a vault, change its description or the workspaces it is available in, or choose where new secrets go: `takesNewSecrets: true` makes the person's agents save new secrets in this connected Only me vault (such as Bitwarden) instead of Private; false goes back to Private.",
  },
  {
    method: "GET",
    pattern: /\/antigravity\/accounts$/,
    text: () =>
      "List the person's own Google Antigravity (Gemini) accounts, with health, plan, usage, models and whether each is used for new work. Connecting one is a Google sign-in, which the person does in the app.",
  },
  {
    method: "GET",
    pattern: /\/cursor\/accounts$/,
    text: () =>
      "List the person's own Cursor accounts, with health, models and whether each is used for new work. Connecting one is a Cursor sign-in, which the person does in the app.",
  },
  {
    method: "DELETE",
    pattern: /\/integrations\/teams\/bot$/,
    text: () =>
      "Disconnect the Microsoft Teams bot from a workspace: it stops accepting work there, and existing chats remain. Needs a workspace admin; connecting it again needs a Microsoft sign-in. `removed: false` means no bot was connected there.",
  },
  {
    method: "DELETE",
    pattern: /\/integrations\/teams\/link$/,
    text: () =>
      "Unlink the person's own Microsoft Teams account: the bot stops accepting work as them until they link it again. Other people's links remain. `removed: false` means they had no link in that workspace; the bot is connected to one workspace, so name that one.",
  },
  {
    method: "POST",
    pattern: /\/personal-instructions\/changes\/:revisionId\/undo$/,
    text: () =>
      "Undo the latest change to the person's own instructions, putting back the text it replaced. Only a change an agent made and the person didn't approve, and only while it is the latest.",
  },
  {
    method: "POST",
    pattern: /\/personal-instructions\/changes\/:revisionId\/dismiss$/,
    text: () =>
      "Dismiss a suggested change to the person's own instructions that is waiting for their review. Only the person can apply one.",
  },
  {
    method: "GET",
    pattern: /\/(codex|claude|supergrok)\/accounts$/,
    text: ({ provider, scope }) =>
      `List the ${provider} subscription accounts connected ${scope}, with health, plan, primary account, whether each is used for new work, and which workspaces it serves.`,
  },
  {
    method: "PATCH",
    pattern: /\/(antigravity|codex|cursor|claude|supergrok)\/accounts\/:accountId$/,
    text: ({ provider }) => `Rename a connected ${provider} subscription account.`,
  },
  {
    method: "DELETE",
    pattern: /\/(antigravity|codex|cursor|claude|supergrok)\/accounts\/:accountId$/,
    text: ({ provider }) =>
      `Disconnect a ${provider} subscription account. New work stops using it; work already running finishes first. Reconnecting needs a new sign-in.`,
  },
  {
    method: "POST",
    pattern: /\/(codex|claude|supergrok)\/accounts\/:accountId\/activate$/,
    text: ({ provider }) =>
      `Make this the primary ${provider} account: when account picking is set to Primary first, new work starts on it and moves to another account only when it can't serve the work.`,
  },
  {
    method: "PATCH",
    pattern: /\/(antigravity|codex|cursor|claude|supergrok)\/accounts\/:accountId\/allocator$/,
    text: ({ provider }) =>
      `Turn "Enable account" on or off for a ${provider} account (enable or disable it, sometimes called pause or resume). Disabled accounts aren't picked for new chats or schedules; running work continues. Send the current allocator version.`,
  },
  {
    method: "PATCH",
    pattern: /\/codex\/accounts\/:accountId\/extra-credits$/,
    text: () =>
      "Turn extra-credit spending on or off for a Codex account. Off by default: when the plan's included usage runs out, work moves to another account or waits instead of spending paid credits.",
  },
  {
    method: "GET",
    pattern: /\/(codex|claude)\/accounts\/:accountId\/usage$/,
    text: ({ provider }) =>
      `Read live usage for one ${provider} account: usage-limit windows (5-hour, weekly), when they reset, extra-credit balance and available usage-limit resets (for Claude, limitResets: each reset's grantId, the limits it clears, how many are left, its expiry and whether it is usable now).`,
  },
  {
    method: "POST",
    pattern: /\/(claude)\/accounts\/:accountId\/usage\/refresh$/,
    text: ({ provider }) => `Fetch fresh usage for one ${provider} account from the provider.`,
  },
  {
    method: "POST",
    pattern: /\/claude\/accounts\/:accountId\/limit-resets\/claim$/,
    text: () =>
      "Use one Claude limit reset on a Claude account: the grantId of a reset the account's usage lists as usable now, and a new requestId. It clears the limits the reset names right away and uses it up, so only do it when the person asked for it. If the answer is retryable, send the same requestId again, never a new one for the same reset. Returns Claude's answer and the account's usage right after.",
  },
  {
    method: "PATCH",
    pattern: /\/(codex|claude|supergrok)\/settings$/,
    text: ({ provider, scope }) =>
      `Choose how ${provider} accounts are picked ${scope} when several are connected: Primary first (new chats start on the primary account and use another account when it can't serve them), or Spread (new chats are shared evenly across accounts that can serve them).`,
  },
  {
    method: "POST",
    pattern: /\/(codex|supergrok)\/connect\/start$/,
    text: ({ provider, scope }) =>
      `Start connecting a ${provider} subscription ${scope} with device sign-in. Returns a short code and a link: give both to the person, who signs in at the provider and enters the code. Then poll with the returned state.`,
  },
  {
    method: "POST",
    pattern: /\/(codex|supergrok)\/connect\/poll$/,
    text: ({ provider }) =>
      `Check a ${provider} device sign-in started with connect/start. Returns pending until the person enters the code, then connected with the new account, or expired.`,
  },
  {
    method: "POST",
    pattern: /\/model-providers\/claude_subscription\/oauth\/start$/,
    text: ({ scope }) =>
      `Start connecting a Claude subscription ${scope}. This sign-in is tied to the person's own browser, so an agent can't finish it: send the person to Settings > Models.`,
  },
  {
    method: "POST",
    pattern: /\/model-providers\/claude_subscription\/oauth\/complete$/,
    text: () =>
      "Finish a Claude subscription sign-in with the code Claude showed. Only the browser that started the sign-in can finish it.",
  },
  {
    method: "POST",
    pattern: /\/claude\/accounts\/setup-token$/,
    text: ({ scope }) =>
      `Connect a Claude subscription ${scope} from a long-lived setup token the person created with Claude Code (claude setup-token).`,
  },
  {
    method: "GET",
    pattern: /\/model-connections\/:kind\/:connectionId\/access$/,
    text: ({ scope }) =>
      `Read which workspaces (including Personal workspaces) and which models a model connection can serve ${scope}, and whether the viewer may change it.`,
  },
  {
    method: "PUT",
    pattern: /\/workspaces\/:workspaceId\/connections\/:connectionId\/list-price$/,
    text: () =>
      "Set what a workspace's own OpenAI, Azure OpenAI or OpenAI-compatible model key's model costs, for usage estimates and spend limits: the catalogue model it is priced like (an Azure deployment's base model), an explicit rate in USD micros per 1M tokens, or null for unknown. Workspace admins.",
  },
  {
    method: "GET",
    pattern: /\/workspaces\/:workspaceId\/model-price-basis-models$/,
    text: () =>
      "List the catalogue models with a known list rate that a workspace model key can be priced like.",
  },
  {
    method: "PUT",
    pattern: /\/model-connections\/:kind\/:connectionId\/access$/,
    text: () =>
      "Change which workspaces and which models a model connection can serve. Workspaces: all (optionally including Personal workspaces), selected ones, or none. Models: all including new ones, or only chosen ones. A workspace's own subscription account stays its workspace's when shared with selected workspaces; serving all workspaces, Personal workspaces or people needs moveToOrganization: true on the organization route, after which only organization admins manage it. Applies to new chats and schedules; running work keeps going.",
  },
  {
    method: "DELETE",
    pattern: /\/model-connections\/:kind\/:connectionId\/access$/,
    text: () =>
      "Stop this workspace from using another workspace's own subscription account that was shared with it. Only that workspace's admins or the organization's can share it here again.",
  },
  {
    method: "GET",
    pattern: /\/organizations\/:organizationId\/model-account-settings$/,
    text: () =>
      "Read the organization's subscription account settings for every workspace: rotation, cross-provider failover and its fallback order, and whether personal accounts are allowed, plus which ones are locked so workspaces cannot change them. The returned personal-fallback value is retired and changes nothing.",
  },
  {
    method: "PATCH",
    pattern: /\/organizations\/:organizationId\/me\/model-account-preferences$/,
    text: () =>
      "Retired: the personal-fallback opt-in no longer changes which account pays. To use your own subscription for the messages you send in a workspace, issue an always, workspace_shared grant on its subscription_connection user-resource authority in that workspace.",
  },
  {
    method: "PATCH",
    pattern: /\/organizations\/:organizationId\/model-account-settings$/,
    text: () =>
      "Change the organization's subscription account settings or lock them. Locking a setting removes every workspace's own value for it. Applies to new work; running work keeps going.",
  },
  {
    method: "GET",
    pattern: /\/model-account-settings\/overview$/,
    text: () =>
      "List every workspace's effective subscription account settings and where each comes from: the organization, the workspace's own value, or locked by the organization.",
  },
  {
    method: "GET",
    pattern: /\/workspaces\/:workspaceId\/model-account-settings$/,
    text: () =>
      "Read a workspace's effective subscription account settings, where each comes from, which ones the organization locked, and whether the viewer may change them.",
  },
  {
    method: "PATCH",
    pattern: /\/workspaces\/:workspaceId\/model-account-settings$/,
    text: () =>
      "Give a workspace its own value for a subscription account setting the organization has not locked, or set it back to follow the organization (null). Workspace and organization admins.",
  },
  {
    method: "GET",
    pattern: /\/model-providers\/:providerKind$/,
    text: ({ scope }) =>
      `Read the API-key model provider connection ${scope} (for example OpenAI, Anthropic API, OpenRouter, AI gateway), without the key itself.`,
  },
  {
    method: "PUT",
    pattern: /\/model-providers\/:providerKind$/,
    text: ({ scope }) =>
      `Connect or replace an API-key model provider ${scope}. The key is stored encrypted and never shown again.`,
  },
  {
    method: "DELETE",
    pattern: /\/model-providers\/:providerKind$/,
    text: ({ scope }) => `Remove an API-key model provider connection ${scope}.`,
  },
  {
    method: "GET",
    pattern: /\/model-providers\/:providerKind\/usage$/,
    text: ({ scope }) => `Read Claude subscription usage ${scope}.`,
  },
  {
    method: "POST",
    pattern: /\/model-providers\/:providerKind\/usage\/refresh$/,
    text: ({ scope }) => `Fetch fresh Claude subscription usage ${scope} from the provider.`,
  },
  {
    method: "GET",
    pattern: /\/model-providers\/:providerKind\/custom-models$/,
    text: ({ scope }) => `List custom model ids added for a provider ${scope}.`,
  },
  {
    method: "POST",
    pattern: /\/model-providers\/:providerKind\/custom-models$/,
    text: ({ scope }) =>
      `Add a custom model id for a provider ${scope}, so it appears in the model picker.`,
  },
  {
    method: "DELETE",
    pattern: /\/model-providers\/:providerKind\/custom-models\/:customModelId$/,
    text: () => "Remove a custom model id.",
  },
  {
    method: "PUT",
    pattern: /\/model-providers\/:providerKind\/custom-models\/:customModelId\/list-price$/,
    text: () =>
      "Set what an organization OpenAI model's or Azure OpenAI deployment's usage costs, for usage estimates and spend limits: the catalogue model it is priced like (an Azure deployment's base model), an explicit rate in USD micros per 1M tokens, or null for unknown. Organization admins.",
  },
  {
    method: "PUT",
    pattern: /\/model-providers\/:providerKind\/custom-models\/:customModelId\/definition$/,
    text: ({ scope }) =>
      `Define or tune a custom model ${scope}: its label, reasoning efforts and default effort, context window, output limit, compaction trigger, capabilities and Claude protocol flags. Replaces the whole definition; null clears it, back to the built-in defaults. Applies from the next turn, and a definition that doesn't fit the model is refused with reasons.`,
  },
  {
    method: "GET",
    pattern: /\/model-providers\/openai_compatible\/endpoints$/,
    text: () =>
      "List the organization's OpenAI-compatible endpoints (base URL, API style and model ids), without their keys.",
  },
  {
    method: "GET",
    pattern: /\/model-providers\/anthropic\/api-keys$/,
    text: () =>
      "List the API keys of the organization's Anthropic API connection, without their values: the connection's own key first, each key's name, its Anthropic organization and whether Anthropic refused it for lack of credits. Organization admins.",
  },
  {
    method: "POST",
    pattern: /\/model-providers\/anthropic\/api-keys$/,
    text: () =>
      "Add another Anthropic API key to the organization's Anthropic API connection, with a name. Its Anthropic API models then run on several keys: each chat keeps one key, and moves to another only when Anthropic refuses its key for lack of credits. Never used for Claude subscription models. The key is checked with Anthropic's free model listing, stored encrypted and never shown again. Connect the first key on the connection itself. Organization admins.",
  },
  {
    method: "PATCH",
    pattern: /\/model-providers\/anthropic\/api-keys\/:keyId$/,
    text: () => "Rename an added Anthropic API key of the organization.",
  },
  {
    method: "DELETE",
    pattern: /\/model-providers\/anthropic\/api-keys\/:keyId$/,
    text: () =>
      "Remove an added Anthropic API key from the organization's Anthropic API connection. The connection's own key is replaced or disconnected on the connection instead.",
  },
  {
    method: "POST",
    pattern: /\/model-providers\/anthropic\/api-keys\/:keyId\/serve-again$/,
    text: () =>
      "Let an organization Anthropic API key that ran out of credits serve again, after credits were added to its Anthropic organization. If it is still out of credits, the next refused request marks it again.",
  },
  {
    method: "POST",
    pattern: /\/model-providers\/openai_compatible\/endpoints$/,
    text: () =>
      "Connect an OpenAI-compatible endpoint for the organization: its base URL (usually ending in /v1), a model id and, if the endpoint needs one, an API key (omit it for keyless servers such as Ollama or LM Studio). The URL must be public HTTPS, except on deployments that allow private network targets (self-hosted), where http and local or LAN addresses work too. An organization can connect several. Organization admins.",
  },
  {
    method: "PUT",
    pattern: /\/model-providers\/openai_compatible\/endpoints\/:connectionId\/key$/,
    text: () =>
      "Replace the API key of an organization OpenAI-compatible endpoint, or add one to an endpoint connected without a key. The key is stored encrypted and never shown again.",
  },
  {
    method: "DELETE",
    pattern: /\/model-providers\/openai_compatible\/endpoints\/:connectionId$/,
    text: () => "Disconnect an organization OpenAI-compatible endpoint.",
  },
  {
    method: "POST",
    pattern: /\/model-providers\/openai_compatible\/endpoints\/:connectionId\/models$/,
    text: () =>
      "Add another model id to an organization OpenAI-compatible endpoint, so it appears in the model picker.",
  },
  {
    method: "DELETE",
    pattern:
      /\/model-providers\/openai_compatible\/endpoints\/:connectionId\/models\/:customModelId$/,
    text: () => "Remove a model id from an organization OpenAI-compatible endpoint.",
  },
  {
    method: "PUT",
    pattern:
      /\/model-providers\/openai_compatible\/endpoints\/:connectionId\/models\/:customModelId\/reasoning$/,
    text: () =>
      "Set the reasoning levels a model on an organization OpenAI-compatible endpoint accepts and its default (null: none), or omit `reasoning` to read them again from the endpoint's /models listing.",
  },
  {
    method: "PUT",
    pattern:
      /\/model-providers\/openai_compatible\/endpoints\/:connectionId\/models\/:customModelId\/list-price$/,
    text: () =>
      "Set what a model on an organization OpenAI-compatible endpoint costs, for usage estimates and spend limits: the catalogue model it is priced like, an explicit rate in USD micros per 1M tokens, or null for unknown. Organization admins.",
  },
  {
    method: "GET",
    pattern: /\/codex\/overview$/,
    text: () =>
      "Codex overview for a workspace: connected accounts, which source it uses (organization or its own) and their status.",
  },
  {
    method: "GET",
    pattern: /\/(codex|supergrok)\/status$/,
    text: ({ provider }) => `Whether ${provider} is connected and usable in this workspace.`,
  },
  {
    method: "GET",
    pattern: /\/codex\/usage$/,
    text: () => "Codex usage across the workspace's accounts.",
  },
  {
    method: "POST",
    pattern: /\/codex\/usage\/refresh$/,
    text: () => "Fetch fresh Codex usage for the workspace's accounts.",
  },
  {
    method: "GET",
    pattern: /\/codex\/source$/,
    text: () =>
      "Whether this workspace's Codex chats use the organization's shared accounts or only the workspace's own.",
  },
  {
    method: "PATCH",
    pattern: /\/codex\/source$/,
    text: () =>
      "Switch this workspace between the organization's shared Codex accounts and its own Codex accounts.",
  },
  {
    method: "DELETE",
    pattern: /\/workspaces\/:workspaceId\/codex$/,
    text: () => "Disconnect the workspace's own Codex sign-in (legacy single-account route).",
  },
  {
    method: "POST",
    pattern: /\/codex\/apps$/,
    text: () =>
      "Choose which Codex account provides Codex Apps (connected ChatGPT apps) in this workspace.",
  },
  {
    method: "DELETE",
    pattern: /\/codex\/apps$/,
    text: () => "Turn Codex Apps off for this workspace.",
  },
  {
    method: "POST",
    pattern: /\/codex\/accounts\/:accountId\/reset-credits\/redeem$/,
    text: () =>
      "Redeem one ChatGPT usage-limit reset for a Codex account, in one call: body { attemptId: a new UUID, creditId: the reset's id from the account's overview }. A workspace's own account is redeemed by the person who connected it; an organization account by an organization owner or admin, even if no workspace uses it. Irreversible and uses up the reset: only when the person asked for it. If the outcome is unknown, call it again with the same attemptId; never start a new attempt for the same reset.",
  },
  {
    method: "GET",
    pattern: /\/organizations\/:organizationId\/codex\/accounts\/:accountId\/overview$/,
    text: () =>
      "Read one organization Codex (ChatGPT) account's live usage and its usage-limit resets (each with its expiry), even when no workspace uses the account. Redeem one with reset-credits/redeem.",
  },
  {
    method: "GET",
    pattern: /\/sessions\/:sessionId\/codex-accounts$/,
    text: () => "List the Codex accounts a session may be pinned to.",
  },
  {
    method: "POST",
    pattern: /\/sessions\/:sessionId\/codex-account$/,
    text: () =>
      "Pin a session to one Codex account, or clear the pin so the workspace's picking rule applies again.",
  },
  {
    method: "POST",
    pattern: /\/sessions\/:sessionId\/realtime\/supergrok$/,
    text: () => "Start a SuperGrok realtime voice connection for a session.",
  },
  // Buying credits: "add $20 to my account" should find these first time.
  {
    method: "GET",
    pattern: /^\/v1\/billing$/,
    text: () => "Read the organization's credit balance: how much money is left to spend.",
  },
  {
    method: "POST",
    pattern: /^\/v1\/billing\/checkout$/,
    text: () =>
      "Buy credits: add money to the organization's balance, for example amountUsd 20 (5 to 10,000). Returns a secure payment page; creating it charges nothing, the person pays on the page.",
  },
  {
    method: "GET",
    pattern: /^\/v1\/billing\/checkout\/:checkoutSessionId$/,
    text: () =>
      "Check whether a credits payment went through, with the new balance once its credits are added.",
  },
  {
    method: "GET",
    pattern: /^\/v1\/billing\/card-verification$/,
    text: () =>
      "Read whether the organization needs a verified card (Free plan sandboxes and Free credit), whether it has one, and whether this person, its owner, can add it (canVerify). A card saved in the billing portal is not a verified card. ownCardMissing: this owner's card from another organization covers only their own work; other members and API keys still need one verified here.",
  },
  {
    method: "POST",
    pattern: /^\/v1\/billing\/card-verification\/setup$/,
    text: () =>
      "Verify a card for the Free plan: returns a secure Stripe page (url) where the organization's owner adds a card. Nothing is charged, and creating the page verifies nothing: give the person the link, and the card is recorded when they finish there. Only the owner can start it. Body { idempotencyKey: a new UUID }.",
  },
  {
    method: "POST",
    pattern: /^\/v1\/billing\/card-verification\/confirm$/,
    text: () =>
      "Confirm a finished card verification by its Stripe checkout session id and read the result. The app does this itself when Stripe returns the person; to check afterwards, read getBillingCardVerification instead.",
  },
  {
    method: "POST",
    pattern: /^\/v1\/billing\/portal$/,
    text: () =>
      "Open the billing portal, where the person sees invoices and changes their payment method. A card saved there does not verify a card for the Free plan; use createBillingCardVerificationSession for that.",
  },
  {
    method: "POST",
    pattern: /\/workspaces\/:workspaceId\/allowance\/grants$/,
    text: () =>
      "Give a workspace extra allowance credits under its spending limit. This doesn't add money to the organization's balance; to buy credits use createBillingCheckout.",
  },
  {
    method: "GET",
    pattern: /\/capabilities\/:capabilityId\/tool-permissions$/,
    text: () =>
      "Read an integration's tool approvals: whether each tool (for example send email or post a message) runs without asking (Allow), asks first (Ask) or is blocked (Block), with the connectionId and revision to pass when changing them.",
  },
  {
    method: "PATCH",
    pattern: /\/capabilities\/:capabilityId\/tool-permissions$/,
    text: () =>
      'Change an integration\'s tool approvals: let tools run without asking (Allow), ask first (Ask) or block them (Block), for named tools (target "tools"), one action of a tool (target "action" with toolName and actionName) or the default for tools without their own approval (target "default"); permission null clears that approval. In Opengeni an app\'s tool call set to Ask asks the viewer to confirm; on a published app address it can\'t ask, so it fails there until it is set to Allow.',
  },
  {
    method: "GET",
    pattern: /\/session-mcp-tool-permissions$/,
    text: () =>
      "Read the tool approvals (Allow, Ask or Block) for MCP servers added to chats, with the revision to pass when changing them.",
  },
  {
    method: "PATCH",
    pattern: /\/session-mcp-tool-permissions$/,
    text: () =>
      'Change the tool approvals for an MCP server added to chats: let tools run without asking (Allow), ask first (Ask) or block them (Block), for named tools (target "tools") or the default for tools without their own approval (target "default"); permission null clears that approval.',
  },
];

/** Actions that must carry a description (subscriptions, models, vault connections and tool approvals). */
export const DESCRIBED_ACTION_PATH =
  /\/(antigravity|codex|cursor|claude|supergrok)(\/|$)|\/model-providers\/|\/model-connections\/|\/model-account-settings(\/|$)|\/vault-providers\/|tool-permissions$/;

function scopeOf(path: string): string {
  return path.startsWith("/v1/organizations/") ? "for the organization" : "in a workspace";
}

function providerOf(path: string): string {
  const match = path.match(
    /\/(antigravity|codex|cursor|claude_subscription|claude|supergrok)(\/|$)/,
  );
  return match ? PROVIDERS[match[1]!]! : "subscription";
}

export function actionDescription(
  entry: Pick<ActionCatalogEntry, "method" | "path">,
): string | undefined {
  const rule = RULES.find(
    (candidate) => candidate.method === entry.method && candidate.pattern.test(entry.path),
  );
  return rule?.text({ provider: providerOf(entry.path), scope: scopeOf(entry.path) });
}
