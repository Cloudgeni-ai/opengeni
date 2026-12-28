// Search across settings: every page in the settings rail, plus the settings
// inside those pages that people look for by name ("voice input", "MCP",
// "invoices"). The index is built from the rail itself, so search never offers
// a page the person can't use: a setting is listed only when its page is. A
// section can add pages outside settings that people look for there (Sidebar).
import { cloneElement, isValidElement, type ReactElement } from "react";
import type { LucideIcon } from "lucide-react";

import type { SettingsRailSection } from "./settings-sidebar";

export interface SettingsSearchEntry {
  id: string;
  /** The page or setting: "Voice input". */
  label: string;
  /** Where it lives: "Workspace · General", or "Organization" for a page. */
  location: string;
  icon: LucideIcon;
  /** The router link, without children. */
  link: ReactElement;
  keywords: readonly string[];
}

/** A setting inside a page, found by its own name. */
interface SettingsTopic {
  label: string;
  keywords?: readonly string[];
  /** Search params that open the setting's own sub-page, when it has one. */
  search?: Record<string, string>;
  /** Listed only when the rail has no page with this id (the setting lives there instead). */
  unlessPage?: string;
  /** The section on its page to scroll to (its id). */
  hash?: string;
}

/**
 * Other words for each page, keyed by settings rail item id. Words people type
 * when they don't know the page's name.
 */
const PAGE_KEYWORDS: Record<string, readonly string[]> = {
  "workspace:general": ["workspace name", "meetings"],
  // "access", "people" and "available here" are the pages' former names.
  "workspace:access": ["access", "people", "members", "invite", "permissions", "roles", "share"],
  "workspace:available": [
    "available here",
    "available",
    "shared",
    "owner",
    "who manages",
    "organization",
    "model accounts",
    "machines",
    "vaults",
    "connectors",
  ],
  "workspace:learning": ["knowledge", "skills", "instructions", "memory", "review", "learn"],
  "workspace:usage": ["budget", "spend", "limit", "monthly", "cost", "your usage"],
  "workspace:api-keys": ["token", "bearer", "sdk", "key"],
  "workspace:developer": ["webhooks", "credential provider", "events", "sdk", "integration"],
  "workspace:cloud": [
    "aws",
    "azure",
    "gcp",
    "google cloud",
    "iam role",
    "federated",
    "workload identity",
    "oidc",
  ],
  "account:mine": [
    "my things",
    "your logins",
    "plans",
    "my logins",
    "only me",
    "personal",
    "where it works",
    "my machines",
    "my subscriptions",
  ],
  "workspace:/workspaces/$workspaceId/insights": [
    "insights",
    "usage",
    "spend",
    "tokens",
    "cost",
    "analytics",
  ],
  "workspace:/workspaces/$workspaceId/insights?view=activity": [
    "insights",
    "activity",
    "blockers",
    "sessions",
    "automations",
    "outcomes",
  ],
  "workspace:/workspaces/$workspaceId/secrets": [
    "passwords",
    "vault",
    "variables",
    "environment variables",
    "tokens",
    "one-time codes",
    "totp",
    "credentials",
    "linked vaults",
    "managed vault",
    "1password",
    "bitwarden",
    "proton pass",
    "keeper",
    "aws secrets manager",
    "azure key vault",
    "google secret manager",
  ],
  "workspace:/workspaces/$workspaceId/rigs": ["sandbox", "rigs", "docker", "image", "setup script"],
  "workspace:/workspaces/$workspaceId/machines": [
    "connected machines",
    "computer",
    "laptop",
    "server",
    "self-hosted",
  ],
  "account:this-computer": [
    "permissions",
    "computer use",
    "this computer",
    "macos permissions",
    "input monitoring",
    "voice",
    "calls",
    "meetings",
    "screen control",
    "screen recording",
    "accessibility",
    "chrome extension",
    "app-shots",
    "microphone",
    "dictation",
    "voice typing",
    "speech to text",
    "shortcut",
    "privacy",
    "control the screen",
  ],
  "organization:general": ["organization name", "organization id", "rename organization"],
  // "people" is the page's former name.
  "organization:people": ["people", "members", "invite", "roles", "owner", "admin", "team"],
  "organization:workspaces": ["new workspace", "create workspace", "delete workspace"],
  "organization:shared": [
    "shared",
    "available",
    "where it works",
    "organization vaults",
    "organization machines",
    "rigs",
    "skills",
    "knowledge",
    "reach",
  ],
  "organization:models": [
    "default model",
    "providers",
    "openai",
    "azure",
    "anthropic",
    "claude",
    "codex",
    "chatgpt",
    "supergrok",
    "xai",
    "subscriptions",
    "ai gateway",
    "llm",
    "compaction",
  ],
  "organization:integrations": [
    "connected tools",
    "allowed connected tools",
    "integrations",
    "connectors",
    "tools",
    "plugins",
  ],
  "organization:agents": [
    "connected agents",
    "outside agents",
    "mcp",
    "mcp server",
    "claude code",
    "cursor",
    "codex",
    "coding agents",
    "ide",
    "install",
  ],
  "organization:insights": ["insights", "usage", "spend", "tokens", "cost", "analytics"],
  "organization:billing": [
    "credits",
    "payments",
    "invoices",
    "receipts",
    "billing history",
    "purchase",
    "stripe",
    "top up",
    "budgets",
    "plan",
    "your plan",
    "card",
  ],
  "organization:developer": [
    "api keys",
    "organization api keys",
    "personal api keys",
    "service accounts",
    "webhooks",
    "sdk",
  ],
  "organization:security": [
    "privacy",
    "private chats",
    "retention",
    "recovery",
    "data",
    "admin access",
    "full access",
  ],
  "account:preferences": [
    "appearance",
    "theme",
    "dark mode",
    "light mode",
    "colors",
    "accent",
    "font",
    "text size",
    "high contrast",
    "simplified interface",
    "sidebar",
    "private chats",
    "learning",
  ],
  "account:security": [
    "account",
    "security",
    "password",
    "passkeys",
    "sign-in methods",
    "google",
    "github",
    "email",
    "privacy",
    "analytics",
  ],
};

/** Settings found by their own name, keyed by the settings rail item id of their page. */
const PAGE_TOPICS: Record<string, readonly SettingsTopic[]> = {
  "workspace:general": [
    // Developer holds the workspace ID; without that page, General does.
    { label: "Workspace ID", keywords: ["id", "sdk"], unlessPage: "workspace:developer" },
    {
      label: "Agent defaults",
      keywords: ["new session defaults", "default agent", "instructions"],
      search: { view: "agent-defaults" },
    },
    { label: "Agent activity", keywords: ["pause agents", "resume agents", "stop"] },
    { label: "Decision cards", keywords: ["inbox", "questions", "approve", "swipe"] },
    { label: "Default machine", keywords: ["computer", "runs on", "new session", "schedule"] },
    { label: "Sandbox environment", keywords: ["default sandbox", "rig"] },
    { label: "Sandbox image", keywords: ["docker", "container"] },
    { label: "Voice input", keywords: ["transcription", "dictation", "microphone", "speech"] },
    {
      label: "Meeting defaults",
      keywords: ["meetings", "recordings", "notes", "retention", "transcripts"],
      search: { view: "meetings" },
    },
    { label: "Video generation", keywords: ["video"] },
    {
      label: "Use connected tools automatically",
      keywords: ["integrations", "connected apps", "tools"],
    },
    { label: "Delete workspace", keywords: ["remove workspace", "danger zone"] },
  ],
  "workspace:access": [
    { label: "Add people", keywords: ["invite", "share workspace"], search: { view: "add" } },
  ],
  "workspace:api-keys": [
    { label: "Create API key", keywords: ["new key", "token"], search: { key: "new" } },
  ],
  // Only in the desktop app, like its page: dictating into any app with a shortcut.
  "account:this-computer": [
    {
      label: "Dictation",
      search: { view: "dictation" },
      keywords: [
        "dictate",
        "voice typing",
        "speech to text",
        "shortcut",
        "hotkey",
        "vocabulary",
        "push to talk",
      ],
    },
    {
      label: "Offer to record calls",
      keywords: ["meetings", "record meetings", "call recording", "zoom", "teams"],
    },
  ],
  "workspace:developer": [
    { label: "Workspace ID", keywords: ["id", "sdk", "api", "tenant"] },
    { label: "Add webhook", keywords: ["events", "callback"], search: { view: "new-webhook" } },
    {
      label: "Credential provider",
      keywords: ["run credentials"],
      search: { view: "credential-provider" },
    },
  ],
  "organization:general": [
    {
      label: "Organization identity",
      keywords: ["identity and mission", "mission", "company profile", "agent changes"],
    },
  ],
  "account:preferences": [
    {
      label: "Appearance",
      keywords: [
        "theme",
        "dark mode",
        "light mode",
        "system",
        "colors",
        "accent",
        "background",
        "foreground",
        "font",
        "text size",
      ],
    },
    { label: "Simplified interface", keywords: ["geni", "shorter menus", "show all features"] },
    {
      label: "Inbox",
      // Preferences' Inbox settings: section#inbox, as the Inbox page's settings icon opens them.
      hash: "inbox",
      keywords: [
        "inbox settings",
        "notifications",
        "paused goals",
        "replies",
        "phone alerts",
        "time-sensitive",
        "focus",
        "teammates",
        "tidy",
        "decision cards",
        "order of cards",
      ],
    },
    {
      label: "Agent learning in your private chats",
      keywords: ["only me", "private chats", "learning", "knowledge", "skills", "memory"],
    },
    {
      label: "Full access for chats you start",
      keywords: ["new chats", "approvals", "stop asking", "without asking", "permission"],
    },
  ],
  "organization:people": [
    { label: "Invite people", keywords: ["add members", "invitation"], search: { view: "invite" } },
  ],
  "organization:workspaces": [
    { label: "New workspace", keywords: ["create workspace"], search: { view: "new-workspace" } },
  ],
  "organization:agents": [
    {
      label: "Opengeni MCP server",
      keywords: ["install", "server url", "claude code", "cursor", "codex", "coding agents"],
    },
  ],
  "organization:models": [
    { label: "Default voice model", keywords: ["voice", "realtime", "speech"] },
    { label: "ElevenLabs", keywords: ["voice", "text to speech", "tts"] },
  ],
  "organization:billing": [
    { label: "Add credits", keywords: ["buy credits", "top up", "payment"] },
    { label: "Promo code", keywords: ["coupon", "redeem", "discount"] },
    {
      label: "Payment details",
      keywords: ["payment method", "card", "update card", "billing address"],
    },
    {
      label: "Receipts",
      keywords: ["receipt", "invoice", "billing history", "payment history", "automatic top-up"],
    },
    { label: "Workspace budgets", keywords: ["budget", "spend limit", "monthly"] },
    // On a workspace's budget page, under Workspace budgets.
    { label: "Member limits", keywords: ["member budget", "per person limit", "spend limit"] },
  ],
  "organization:developer": [
    {
      label: "Create organization API key",
      keywords: ["new key", "token"],
      search: { view: "new-key" },
    },
    { label: "Personal API keys", keywords: ["personal key", "token"] },
    { label: "Service accounts", keywords: ["bot", "machine user"] },
  ],
  "organization:security": [
    // As the page names them, in page order, with the words people use for them.
    {
      label: "EU-only inference",
      keywords: [
        "eu",
        "eu-only",
        "europe",
        "european union",
        "data residency",
        "residency",
        "region",
        "gdpr",
        "location",
        "data location",
      ],
    },
    { label: "Personal workspaces", keywords: ["private workspace", "chats and automations"] },
    {
      label: "Only me chats and automations",
      keywords: ["private chats", "private automations", "visibility"],
    },
    {
      label: "New chats and automations",
      keywords: ["default visibility", "who can see", "sharing"],
    },
    { label: "Admins see Only me automations", keywords: ["private automations", "visibility"] },
    {
      label: "Actions in chat",
      keywords: ["agents", "confirm", "invite", "share", "settings in chat"],
    },
    { label: "Full access for chats", keywords: ["agents", "agent sessions", "admin", "elevate"] },
    {
      label: "Members connect their own machines",
      keywords: ["own machines", "connected machines", "computers", "servers", "connect a machine"],
    },
    {
      label: "Keep a removed person's data",
      keywords: ["data retention", "retention", "delete data", "removed people", "offboarding"],
    },
    { label: "Recovery contacts", keywords: ["recovery", "lost access", "owners"] },
  ],
  "account:security": [
    { label: "Password", keywords: ["change password", "sign in"] },
    { label: "Passkeys", keywords: ["passkey", "face id", "touch id", "security key", "sign in"] },
    { label: "Analytics preferences", keywords: ["privacy", "tracking", "cookies"] },
  ],
};

/** The same link with extra search params or a section to scroll to. */
function withTarget(link: ReactElement, topic: SettingsTopic): ReactElement {
  const { search: extra, hash } = topic;
  if ((!extra && !hash) || !isValidElement(link)) return link;
  const props = link.props as { search?: unknown };
  const current =
    props.search && typeof props.search === "object"
      ? (props.search as Record<string, unknown>)
      : {};
  return cloneElement(link as ReactElement<{ search?: unknown; hash?: string }>, {
    ...(extra ? { search: { ...current, ...extra } } : {}),
    ...(hash ? { hash } : {}),
  });
}

/**
 * Every page in the rail and the settings inside them, in rail order. A page's
 * `withoutTopics` (settings it doesn't show the person) aren't offered.
 */
export function settingsSearchEntries(
  sections: readonly SettingsRailSection[],
  showPurchasePrompts = true,
): SettingsSearchEntry[] {
  const entries: SettingsSearchEntry[] = [];
  const pages = new Set(
    sections.flatMap((section) => [
      ...section.groups.flatMap((group) => group.items.map((item) => item.id)),
      ...(section.searchOnly ?? []).map((page) => page.id),
    ]),
  );
  const listed = (topic: SettingsTopic) => !topic.unlessPage || !pages.has(topic.unlessPage);
  const topicsOf = (page: { id: string; withoutTopics?: readonly string[] }) =>
    (PAGE_TOPICS[page.id] ?? []).filter((topic) => !page.withoutTopics?.includes(topic.label));
  for (const section of sections) {
    for (const group of section.groups) {
      // Under Advanced, a page's place is the scope it belongs to.
      const location = section.collapsible && group.label ? group.label : section.label;
      for (const item of group.items) {
        const limitedBilling = item.id === "organization:billing" && !showPurchasePrompts;
        entries.push({
          id: item.id,
          label: item.label,
          location,
          icon: item.icon,
          link: item.link,
          keywords: limitedBilling
            ? ["credit balance", "plan", "workspace budgets"]
            : (PAGE_KEYWORDS[item.id] ?? []),
        });
        for (const topic of limitedBilling ? [] : topicsOf(item).filter(listed)) {
          entries.push({
            id: `${item.id}#${topic.label}`,
            label: topic.label,
            location: `${location} · ${item.label}`,
            icon: item.icon,
            link: withTarget(item.link, topic),
            keywords: topic.keywords ?? [],
          });
        }
      }
    }
    for (const page of section.searchOnly ?? []) {
      const location = page.location ?? section.label;
      entries.push({
        id: page.id,
        label: page.label,
        location,
        icon: page.icon,
        link: page.link,
        keywords: page.keywords ?? PAGE_KEYWORDS[page.id] ?? [],
      });
      for (const topic of topicsOf(page).filter(listed)) {
        entries.push({
          id: `${page.id}#${topic.label}`,
          label: topic.label,
          location: `${location} · ${page.label}`,
          icon: page.icon,
          link: withTarget(page.link, topic),
          keywords: topic.keywords ?? [],
        });
      }
    }
  }
  return entries;
}

function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** True when a word in `text` starts with `token`. */
function hasWordStartingWith(text: string, token: string): boolean {
  return text === token || text.startsWith(token) || text.includes(` ${token}`);
}

/**
 * Entries matching every word of the query, best first: the name itself, then
 * a word of the name, then its other words and where it lives.
 */
export function searchSettings(
  entries: readonly SettingsSearchEntry[],
  query: string,
): SettingsSearchEntry[] {
  const normalizedQuery = normalize(query);
  if (!normalizedQuery) return [];
  const tokens = normalizedQuery.split(" ");
  const scored: { entry: SettingsSearchEntry; score: number; index: number }[] = [];
  entries.forEach((entry, index) => {
    const label = normalize(entry.label);
    const keywords = entry.keywords.map(normalize).join(" ");
    const everything = `${label} ${keywords} ${normalize(entry.location)}`;
    if (!tokens.every((token) => hasWordStartingWith(everything, token))) return;
    let score = 0;
    if (label === normalizedQuery) score = 100;
    else if (label.startsWith(normalizedQuery)) score = 80;
    else if (tokens.every((token) => hasWordStartingWith(label, token))) score = 60;
    else if (entry.keywords.some((keyword) => normalize(keyword).startsWith(normalizedQuery)))
      score = 40;
    else if (tokens.some((token) => hasWordStartingWith(label, token))) score = 20;
    scored.push({ entry, score, index });
  });
  return scored
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ entry }) => entry);
}
