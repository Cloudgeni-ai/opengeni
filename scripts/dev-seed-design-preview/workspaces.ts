import { CONVERSATIONS, type SessionSeed } from "./conversations";
import type { VaultSeed } from "./surfaces";

type Grant = "viewer" | "member" | "admin";
export type WorkspaceSeed = {
  name: string;
  grants: Record<string, Grant>;
  /** Workspace vaults, shaped like migrated Variable Sets (see VaultSeed). */
  vaults: Omit<VaultSeed, "scope">[];
  schedules: {
    name: string;
    prompt: string;
    schedule: Record<string, unknown>;
    overlapPolicy?: string;
    /** Narrows every run to this vault. */
    vault?: string;
  }[];
  apiKeys: {
    name: string;
    description: string;
    permissions: string[];
    expires?: "future" | "expired";
    revoked?: boolean;
  }[];
  instructions: string[];
  knowledge: {
    group: string;
    /** A parent collection seeded earlier in this list: collections nest. */
    parent?: string;
    entries: { title: string; kind: string; content: string }[];
  }[];
  sessions: SessionSeed[];
};

export const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();

export const WORKSPACES: WorkspaceSeed[] = [
  {
    name: "Platform engineering",
    grants: { maria: "admin", jonas: "member", aiko: "viewer", tom: "member" },
    vaults: [
      {
        name: "AWS production",
        description: "Read-only role for cost and inventory checks.",
        vars: {
          AWS_ACCESS_KEY_ID: "AKIAFAKEEXAMPLE00001",
          AWS_SECRET_ACCESS_KEY: "fake-secret-not-real-0001",
          AWS_REGION: "eu-north-1",
          AWS_ACCOUNT_ID: "000000000001",
        },
        updates: {
          AWS_ACCESS_KEY_ID: ["AKIAFAKEEXAMPLE00002", "AKIAFAKEEXAMPLE00003"],
          AWS_SECRET_ACCESS_KEY: ["fake-secret-not-real-0002"],
        },
      },
      {
        name: "GitHub automation",
        description: "Bot token for dependency update pull requests.",
        vars: {
          GITHUB_BOT_TOKEN: "ghp_fakefakefakefakefake0001",
          GITHUB_ORG: "acme-robotics",
        },
        updates: { GITHUB_BOT_TOKEN: ["ghp_fakefakefakefakefake0002"] },
      },
      {
        name: "Datadog",
        description: "Monitoring API access.",
        vars: {
          DD_API_KEY: "fake-dd-api-key",
          DD_APP_KEY: "fake-dd-app-key",
          DD_SITE: "datadoghq.eu",
        },
      },
      {
        name: "Staging database",
        description: "Staging Postgres for migration dry runs.",
        vars: {
          DATABASE_URL: "postgres://app:fake@staging-db.acme.dev:5432/app",
          PGSSLMODE: "require",
          PGUSER: "app",
        },
        updates: { PGSSLMODE: ["verify-full"] },
      },
    ],
    schedules: [
      {
        name: "Summarize new Sentry errors",
        prompt: "Summarize new Sentry errors since the last run and group them by service.",
        schedule: { type: "interval", everySeconds: 3600 },
        overlapPolicy: "skip",
      },
      {
        name: "Check AWS cost anomalies",
        prompt:
          "Compare yesterday's AWS spend with the 14-day average and flag services above 20%.",
        schedule: {
          type: "calendar",
          timeZone: "Europe/Oslo",
          hour: 8,
          minute: 0,
        },
        vault: "AWS production",
      },
      {
        name: "Weekly dependency update PR",
        prompt: "Open one pull request that bumps patch-level dependencies in the main services.",
        schedule: {
          type: "calendar",
          timeZone: "Europe/Oslo",
          hour: 9,
          minute: 30,
          daysOfWeek: ["MONDAY"],
        },
        overlapPolicy: "buffer_one",
        vault: "GitHub automation",
      },
      {
        name: "Monthly access review",
        prompt: "List users and API keys with production access and highlight inactive ones.",
        schedule: { type: "interval", everySeconds: 2_592_000 },
        vault: "Datadog",
      },
    ],
    apiKeys: [
      {
        name: "CI pipeline",
        description: "Starts review sessions from CI.",
        permissions: ["workspace:read", "sessions:create", "sessions:read"],
      },
      {
        name: "Terraform runner",
        description: "Lists secrets and uses them by reference during plan.",
        permissions: ["workspace:read", "secrets:list", "secrets:use"],
        expires: "future",
      },
      {
        name: "Old deploy hook",
        description: "Replaced by the CI pipeline key.",
        permissions: ["workspace:read", "sessions:create"],
        expires: "expired",
      },
      {
        name: "Leaked test key",
        description: "Revoked after it was pasted in a ticket.",
        permissions: ["workspace:read"],
        revoked: true,
      },
    ],
    instructions: [
      "Prefer small, reviewable pull requests. Always run the unit tests before proposing a change.",
      "Prefer small, reviewable pull requests. Always run the unit tests before proposing a change.\n\nNever apply Terraform changes; produce a plan and ask for approval.",
      "Prefer small, reviewable pull requests (under 400 lines). Always run the unit tests before proposing a change.\n\nNever apply Terraform changes; produce a plan and ask for approval.\n\nTag the owning team from CODEOWNERS on every pull request.",
    ],
    knowledge: [
      {
        group: "Runbooks",
        entries: [
          {
            title: "Rolling back a bad deploy",
            kind: "note",
            content:
              "Use the deploy dashboard to pick the previous release, then run the rollback job. Confirm error rates return to baseline within 10 minutes.",
          },
          {
            title: "Database failover",
            kind: "note",
            content:
              "Promote the replica in the secondary region, update the DNS alias, then page the on-call database owner.",
          },
        ],
      },
      {
        group: "Payments",
        parent: "Runbooks",
        entries: [
          {
            title: "Card processor is returning errors",
            kind: "incident",
            content:
              "When the processor error rate passes 2%, switch checkout to the backup processor from the payments dashboard and post in #payments-oncall.",
          },
          {
            title: "Retry failed payouts",
            kind: "note",
            content:
              "Failed payouts are retried automatically for 3 days. After that, re-queue them from the payouts admin page with the original idempotency key.",
          },
          {
            title: "Never replay a charge by hand",
            kind: "requirement",
            content:
              "Charges are only retried through the payments service, which reuses the idempotency key. Replaying a request by hand can charge the customer twice.",
          },
          {
            title: "Payment webhooks are processed in order per account",
            kind: "decision",
            content:
              "We queue processor webhooks per merchant account so a refund can never be applied before its charge.",
          },
        ],
      },
      {
        group: "Refunds",
        parent: "Payments",
        entries: [
          {
            title: "Issue a partial refund",
            kind: "note",
            content:
              "Open the charge in the payments admin, choose Refund, enter the amount and a reason. The customer sees it in 5-10 business days.",
          },
          {
            title: "Refunds over $5,000 need a second approver",
            kind: "requirement",
            content: "Finance must approve any single refund above $5,000 before it is issued.",
          },
          {
            title: "Refund window is 90 days",
            kind: "fact",
            content:
              "The card processor rejects refunds on charges older than 90 days; use a bank transfer instead.",
          },
        ],
      },
      {
        group: "Deploys",
        parent: "Runbooks",
        entries: [
          {
            title: "Deploy freeze on Fridays after 14:00",
            kind: "decision",
            content:
              "No production deploys after 14:00 on Fridays unless it fixes an active incident.",
          },
          {
            title: "Canary before full rollout",
            kind: "requirement",
            content:
              "Every production deploy runs on the canary pool for 15 minutes with error rates at baseline before it rolls out everywhere.",
          },
          {
            title: "Deploy pipeline takes about 12 minutes",
            kind: "fact",
            content:
              "Build 4 minutes, tests 5 minutes, canary and rollout 3 minutes on a normal day.",
          },
          {
            title: "Stuck deploy lock",
            kind: "incident",
            content:
              "A cancelled pipeline can leave the deploy lock held. Release it with `deployctl unlock` after checking no rollout is running.",
          },
        ],
      },
      {
        group: "Architecture decisions",
        entries: [
          {
            title: "Use Postgres for the job queue",
            kind: "decision",
            content:
              "We keep background jobs in Postgres with SKIP LOCKED instead of adding a separate broker, to reduce operational load.",
          },
          {
            title: "Services must expose /healthz",
            kind: "requirement",
            content:
              "Every service exposes an unauthenticated /healthz endpoint returning 200 when it can serve traffic.",
          },
          {
            title: "March staging outage",
            kind: "incident",
            content:
              "Staging was down for 3 hours after a certificate expired. We now alert 14 days before expiry.",
          },
        ],
      },
    ],
    sessions: CONVERSATIONS["Platform engineering"]!,
  },
  {
    name: "Customer success",
    grants: { maria: "member", aiko: "admin", jonas: "viewer" },
    vaults: [
      {
        name: "Zendesk",
        description: "Ticket export access.",
        vars: {
          ZENDESK_SUBDOMAIN: "acme-robotics",
          ZENDESK_EMAIL: "support@acme.dev",
          ZENDESK_API_TOKEN: "fake-zendesk-token-1",
        },
        updates: { ZENDESK_API_TOKEN: ["fake-zendesk-token-2"] },
      },
      {
        name: "HubSpot",
        description: "CRM read access.",
        vars: {
          HUBSPOT_PRIVATE_APP_TOKEN: "pat-fake-0001",
          HUBSPOT_PORTAL_ID: "00000001",
        },
      },
      {
        name: "Status page",
        description: "Incident posting.",
        vars: {
          STATUSPAGE_API_KEY: "fake-status-key",
          STATUSPAGE_PAGE_ID: "fakepage01",
        },
      },
    ],
    schedules: [
      {
        name: "Daily ticket digest",
        prompt: "Summarize yesterday's new tickets by theme and flag anything urgent.",
        schedule: {
          type: "calendar",
          timeZone: "Europe/Oslo",
          hour: 7,
          minute: 45,
          daysOfWeek: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"],
        },
        vault: "Zendesk",
      },
      {
        name: "Churn risk report",
        prompt: "List accounts with falling usage and open escalations.",
        schedule: {
          type: "calendar",
          timeZone: "Europe/Oslo",
          hour: 10,
          minute: 0,
          daysOfWeek: ["FRIDAY"],
        },
        vault: "HubSpot",
      },
      {
        name: "Hourly SLA watch",
        prompt: "Check for tickets close to breaching their first-response SLA.",
        schedule: { type: "interval", everySeconds: 3600 },
        overlapPolicy: "skip",
      },
    ],
    apiKeys: [
      {
        name: "Help center widget",
        description: "Creates sessions from the help center.",
        permissions: ["sessions:create", "sessions:read"],
        expires: "future",
      },
      {
        name: "Legacy Zapier",
        description: "Old automation, no longer used.",
        permissions: ["sessions:create"],
        expires: "expired",
      },
      {
        name: "Contractor key",
        description: "Revoked when the contract ended.",
        permissions: ["workspace:read"],
        revoked: true,
      },
    ],
    instructions: [
      "Write replies in a friendly, plain tone. Never promise dates for fixes.",
      "Write replies in a friendly, plain tone. Never promise dates for fixes.\n\nAlways link the relevant help center article when one exists.",
    ],
    knowledge: [
      {
        group: "Support playbooks",
        entries: [
          {
            title: "Refund policy",
            kind: "fact",
            content:
              "Customers can request a full refund within 30 days of purchase. After that, refunds need approval from finance.",
          },
          {
            title: "Escalating to engineering",
            kind: "note",
            content:
              "Escalate when a bug blocks more than one customer or data may be lost. Include account id, steps and screenshots.",
          },
        ],
      },
    ],
    sessions: CONVERSATIONS["Customer success"]!,
  },
  {
    name: "Finance ops",
    grants: { maria: "viewer", tom: "viewer" },
    vaults: [
      {
        name: "Accounting system",
        description: "Bookkeeping API access.",
        vars: {
          LEDGER_API_URL: "https://ledger.example.test/api",
          LEDGER_API_TOKEN: "fake-ledger-token-1",
          LEDGER_COMPANY_ID: "1001",
        },
        updates: {
          LEDGER_API_TOKEN: ["fake-ledger-token-2", "fake-ledger-token-3"],
        },
      },
      {
        name: "Bank feed",
        description: "Read-only bank transactions.",
        vars: {
          BANK_CLIENT_ID: "fake-bank-client",
          BANK_CLIENT_SECRET: "fake-bank-secret",
          BANK_ACCOUNT: "NO00 0000 0000 000",
        },
      },
      {
        name: "Stripe (test)",
        description: "Test-mode payments export.",
        vars: {
          STRIPE_SECRET_KEY: "sk_test_fakefakefake",
          STRIPE_ACCOUNT: "acct_fake0001",
        },
      },
    ],
    schedules: [
      {
        name: "Month-end close checklist",
        prompt: "Prepare the month-end close checklist and list missing receipts.",
        schedule: { type: "interval", everySeconds: 2_592_000 },
        vault: "Accounting system",
      },
      {
        name: "Weekly cash position",
        prompt: "Summarize the cash position across accounts.",
        schedule: {
          type: "calendar",
          timeZone: "Europe/Oslo",
          hour: 8,
          minute: 30,
          daysOfWeek: ["MONDAY"],
        },
        vault: "Bank feed",
      },
      {
        name: "Invoice reminders",
        prompt: "Draft reminders for invoices more than 14 days overdue.",
        schedule: {
          type: "calendar",
          timeZone: "Europe/Oslo",
          hour: 13,
          minute: 0,
          daysOfWeek: ["TUESDAY", "THURSDAY"],
        },
        overlapPolicy: "skip",
      },
    ],
    apiKeys: [
      {
        name: "Reporting export",
        description: "Nightly report export.",
        permissions: ["workspace:read", "sessions:read"],
      },
      {
        name: "Audit 2025",
        description: "Temporary key for the external audit.",
        permissions: ["workspace:read"],
        expires: "expired",
      },
    ],
    instructions: [
      "Treat all amounts as NOK unless stated otherwise. Never initiate payments.",
      "Treat all amounts as NOK unless stated otherwise. Never initiate payments.\n\nRound reported totals to whole kroner and show the source report for each figure.",
    ],
    knowledge: [
      {
        group: "Finance policies",
        entries: [
          {
            title: "Expense approval limits",
            kind: "requirement",
            content:
              "Expenses above 10 000 NOK need approval from a finance admin before reimbursement.",
          },
          {
            title: "Fiscal year",
            kind: "fact",
            content: "Acme Robotics uses the calendar year as its fiscal year.",
          },
        ],
      },
    ],
    sessions: CONVERSATIONS["Finance ops"]!,
  },
  {
    name: "Design preview",
    grants: { maria: "admin", jonas: "member", aiko: "member", tom: "viewer" },
    vaults: [
      {
        name: "Figma",
        description: "Read design files for handoff notes.",
        vars: { FIGMA_TOKEN: "figd_fake_0001", FIGMA_TEAM_ID: "000001" },
        updates: { FIGMA_TOKEN: ["figd_fake_0002"] },
      },
      {
        name: "Preview deploys",
        description: "Vercel-like preview environment.",
        vars: {
          PREVIEW_TOKEN: "fake-preview-token",
          PREVIEW_PROJECT: "acme-web",
          PREVIEW_TEAM: "acme",
        },
      },
      {
        name: "Analytics",
        description: "Product analytics read key.",
        vars: {
          ANALYTICS_PROJECT_ID: "fake-project",
          ANALYTICS_READ_KEY: "fake-read-key",
        },
      },
      {
        name: "Empty set",
        description: "Created for the empty state.",
        vars: {},
      },
    ],
    schedules: [
      {
        name: "Screenshot regression sweep",
        prompt: "Capture screenshots of the main pages and compare with last week's baseline.",
        schedule: {
          type: "calendar",
          timeZone: "Europe/Oslo",
          hour: 6,
          minute: 0,
        },
      },
      {
        name: "Accessibility audit",
        prompt: "Run an accessibility audit of the marketing site and list new issues.",
        schedule: {
          type: "calendar",
          timeZone: "Europe/Oslo",
          hour: 11,
          minute: 15,
          daysOfWeek: ["WEDNESDAY"],
        },
        vault: "Preview deploys",
      },
      {
        name: "Design token drift check",
        prompt: "Compare design tokens in code with the Figma library.",
        schedule: { type: "interval", everySeconds: 21_600 },
        overlapPolicy: "skip",
        vault: "Figma",
      },
      {
        name: "Launch day check",
        prompt: "Verify the launch page renders on mobile and desktop.",
        schedule: { type: "once", runAt: inDays(30), timeZone: "Europe/Oslo" },
      },
    ],
    apiKeys: [
      {
        name: "Storybook bot",
        description: "Posts preview links.",
        permissions: ["workspace:read", "sessions:create", "sessions:read"],
        expires: "future",
      },
      {
        name: "Old preview hook",
        description: "Superseded by Storybook bot.",
        permissions: ["sessions:create"],
        expires: "expired",
      },
      {
        name: "Shared in chat",
        description: "Revoked after being shared in a chat.",
        permissions: ["workspace:read"],
        revoked: true,
      },
    ],
    instructions: [
      "Follow the design system: use existing components before creating new ones.",
      "Follow the design system: use existing components before creating new ones.\n\nCheck every change in light and dark mode, and at phone width.",
    ],
    knowledge: [
      {
        group: "Design system",
        entries: [
          {
            title: "Spacing scale",
            kind: "fact",
            content: "Spacing uses a 4px base: 4, 8, 12, 16, 24, 32, 48.",
          },
          {
            title: "Buttons use sentence case",
            kind: "decision",
            content: "All button labels use sentence case, never title case or all caps.",
          },
          {
            title: "Contrast requirement",
            kind: "requirement",
            content: "Text must meet WCAG AA contrast (4.5:1) in both themes.",
          },
        ],
      },
      {
        group: "Research notes",
        entries: [
          {
            title: "Onboarding interviews",
            kind: "note",
            content:
              "Five interviews with new admins: most expected to invite teammates before creating a workspace.",
          },
        ],
      },
    ],
    sessions: CONVERSATIONS["Design preview"]!,
  },
];
