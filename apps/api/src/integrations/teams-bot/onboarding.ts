import type { App } from "@microsoft/teams.apps";
import type { Settings } from "@opengeni/config";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  type TeamsInstallation,
  claimTeamsWelcome,
  getTeamsInstallation,
  pruneTeamsWelcomes,
  releaseTeamsWelcome,
} from "@opengeni/db";
import { teamsSelfServeTenantAllowed } from "../teams-admin-proof";
import {
  TEAMS_CONNECT_REMINDER_TEXT,
  TEAMS_DEFAULT_APP_NAME,
  TEAMS_SHARED_CONNECT_TEXT,
  TEAMS_WORK_ACCOUNT_TEXT,
  type TeamsExperienceState,
  teamsConnectText,
  teamsWelcomeCard,
  teamsWelcomeLinks,
} from "../teams-experience";
import {
  type TeamsOnboardingBudgets,
  createTeamsOnboardingBudgets,
} from "../teams-onboarding-limit";
import {
  type TeamsLinkProof,
  type TeamsMessage,
  type TeamsPersonalInstall,
  teamsBotConfigured,
  teamsServiceUrl,
  teamsTenantEnabled,
} from "../teams-protocol";
import {
  type TeamsPersonalContact,
  configuredBase,
  proofLink,
  teamsSharedConversationsEnabled,
} from "./context";
import { send, sendReserved, teamsReceipt, teamsSendFailure } from "./replies";
import { teamsIdentity, teamsRoutingState } from "./route-authority";

const onboardingBudgetsByDeps = new WeakMap<ApiRouteDeps, TeamsOnboardingBudgets>();

/**
 * The welcome card (see teamsWelcomeCard) for someone who added the bot for
 * themselves; only ever sent to their 1:1 chat. `connectUrl` carries an
 * identity proof, so it is minted only when the card shows the button.
 */
async function sendTeamsWelcome(
  deps: ApiRouteDeps,
  app: App,
  m: Pick<TeamsMessage, "serviceUrl" | "conversationId">,
  state: TeamsExperienceState,
  connectUrl?: () => string,
): Promise<string | null> {
  const { summary, card } = teamsWelcomeCard(
    state,
    teamsWelcomeLinks(configuredBase(deps)),
    connectUrl,
  );
  // The SDK's input type omits the Bot Framework `summary` field.
  const notification: { summary?: string } = { summary };
  const client = app.api.fromServiceUrl({ serviceUrl: teamsServiceUrl(m.serviceUrl) });
  const response = await client.conversations.createActivity(m.conversationId, {
    type: "message",
    ...notification,
    attachments: [{ contentType: "application/vnd.microsoft.card.adaptive", content: card }],
  });
  return teamsReceipt(response);
}

const ONBOARDING_TEXT = {
  setup: () => "Connect Teams to Opengeni.",
  link: () => "Link your Opengeni account to use this bot.",
  connect: (appName: string) => `Welcome to ${appName}. ${teamsConnectText(appName)}`,
} as const;

const ONBOARDING_ACTION = {
  setup: "Connect Teams",
  link: "Link account",
  connect: "Connect your organization",
} as const;

/** The notice for a tenant that isn't admitted, with the operator's support address when set. */
export function teamsTenantUnavailableText(
  settings: Pick<Settings, "supportEmail"> & Partial<Pick<Settings, "teamsAppName">>,
): string {
  const appName = settings.teamsAppName ?? TEAMS_DEFAULT_APP_NAME;
  return settings.supportEmail
    ? `${appName} isn't available for your organization yet. Your Microsoft 365 or Teams admin can request access at ${settings.supportEmail}.`
    : `${appName} isn't available for your organization yet. Your Microsoft 365 or Teams admin can contact the Opengeni team to request access.`;
}

export const TEAMS_SETUP_CONFIRMED_TEXT =
  "Opengeni is now connected for your organization. Send me a message to start. Everyone else in your organization links their own Opengeni account the first time they message me.";

/** Identity proofs stay in a personal chat and only in the button destination. */
export async function sendTeamsOnboarding(
  app: App,
  m: Pick<TeamsMessage, "personal" | "serviceUrl" | "conversationId">,
  purpose: "setup" | "link" | "connect",
  url: string,
  appName: string = TEAMS_DEFAULT_APP_NAME,
): Promise<string | null> {
  if (!m.personal) throw new Error("teams_onboarding_requires_personal_chat");
  const text = ONBOARDING_TEXT[purpose](appName);
  const client = app.api.fromServiceUrl({ serviceUrl: teamsServiceUrl(m.serviceUrl) });
  const response = await client.conversations.createActivity(m.conversationId, {
    type: "message",
    text,
    textFormat: "plain",
    attachments: [
      {
        contentType: "application/vnd.microsoft.card.adaptive",
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.2",
          actions: [
            {
              type: "Action.OpenUrl",
              title: ONBOARDING_ACTION[purpose],
              url,
            },
          ],
        },
      },
    ],
  });
  return teamsReceipt(response);
}

export type TeamsUnconnectedOutcome =
  | "tenant_disabled"
  | "tenant_unavailable_notice_sent"
  | "setup_link_sent"
  | "connect_link_sent"
  | "connect_reminder_sent"
  | "work_account_notice_sent"
  | "shared_connect_reminder_sent"
  | "onboarding_reply_limited"
  | "setup_not_permitted";

export function onboardingBudgets(deps: ApiRouteDeps): TeamsOnboardingBudgets {
  let budgets = onboardingBudgetsByDeps.get(deps);
  if (!budgets) {
    budgets = createTeamsOnboardingBudgets(deps.db, (error) =>
      deps.observability?.warn("Teams onboarding limits fell back to memory", {
        error: error instanceof Error ? error.message : String(error),
      }),
    );
    onboardingBudgetsByDeps.set(deps, budgets);
  }
  return budgets;
}

/** An admitted Microsoft work or school tenant may be connected by its own administrator. */
export function teamsSelfServeSetupAvailable(settings: Settings, tenantId: string): boolean {
  return (
    settings.teamsBotSelfServeSetupEnabled &&
    teamsTenantEnabled(settings, tenantId) &&
    teamsSelfServeTenantAllowed(tenantId)
  );
}

/**
 * Whether this tenant is a personal Microsoft account's, which can never
 * connect Opengeni, on a deployment where organizations connect themselves.
 */
function teamsWorkAccountRequired(settings: Settings, tenantId: string): boolean {
  return (
    settings.teamsBotSelfServeSetupEnabled &&
    teamsTenantEnabled(settings, tenantId) &&
    !teamsSelfServeTenantAllowed(tenantId)
  );
}

/**
 * The way forward for a person whose Teams organization has no active
 * connection: an operator-approved installer gets the setup link, everyone
 * else gets a welcome with the self-serve Connect your organization link (or a
 * not-available notice when the tenant isn't admitted, or a work or school
 * account notice for a personal Microsoft account). Once a person's or
 * tenant's cards are used up, a short reminder that points to help (which
 * always answers with the way forward) is sent instead of silence, from its
 * own larger budget. In a group chat or channel, a mention gets a reminder to
 * message the bot directly. Replies are bounded per person, per tenant and
 * across the deployment, so a tenant can't make the bot answer every message
 * forever. Installing the app (`source` "install") gets at most a welcome,
 * from its own smaller budget, and never a not-available notice. The operator
 * setup link, which skips the Microsoft sign-in, only answers a person's own
 * authenticated 1:1 message: an install event's sender needn't be the person
 * whose chat it is.
 */
export async function replyToUnconnectedTeamsTenant(
  deps: ApiRouteDeps,
  app: App,
  m: TeamsPersonalContact & Pick<TeamsMessage, "botId"> & { threadId?: string | null },
  source: "message" | "install" = "message",
  budgets: TeamsOnboardingBudgets = onboardingBudgets(deps),
): Promise<TeamsUnconnectedOutcome> {
  const admitted = teamsTenantEnabled(deps.settings, m.tenantId);
  if (!m.personal) {
    if (!admitted) return "tenant_disabled";
    const reminder =
      source === "message" && deps.settings.teamsBotSelfServeSetupEnabled
        ? await budgets.sharedNotice.reserve(m.tenantId, m.actorId)
        : null;
    if (!reminder) return "setup_not_permitted";
    await sendReserved(reminder, () =>
      send(app, { ...m, threadId: m.threadId ?? null }, TEAMS_SHARED_CONNECT_TEXT),
    );
    return "shared_connect_reminder_sent";
  }
  if (!admitted) {
    const notice =
      source === "message" &&
      deps.settings.teamsBotSelfServeSetupEnabled &&
      teamsBotConfigured(deps.settings)
        ? await budgets.unavailableNotice.reserve(m.tenantId, m.actorId)
        : null;
    if (!notice) return "tenant_disabled";
    await sendReserved(notice, () =>
      send(app, { ...m, threadId: null }, teamsTenantUnavailableText(deps.settings)),
    );
    return "tenant_unavailable_notice_sent";
  }
  if (
    source === "message" &&
    deps.settings.teamsBotSetupAdminIds.includes(`${m.tenantId}:${m.actorId}`)
  ) {
    await sendTeamsOnboarding(
      app,
      m,
      "setup",
      proofLink(deps, m, null),
      deps.settings.teamsAppName,
    );
    return "setup_link_sent";
  }
  const personal = { ...m, threadId: null };
  const budget = source === "install" ? budgets.installWelcome : budgets.connect;
  // Installing the app gets the full welcome card in every state, with the
  // way forward, from the install budget and then the reminders'.
  const installWelcome = (connect: boolean) =>
    sendTeamsWelcome(
      deps,
      app,
      personal,
      experienceState(true, null, null, false, { deps, tenantId: m.tenantId }),
      connect ? () => proofLink(deps, m, null) : undefined,
    );
  if (teamsWorkAccountRequired(deps.settings, m.tenantId)) {
    // A used-up install budget falls back to the reminders' for the same welcome.
    const granted =
      (await budget.reserve(m.tenantId, m.actorId)) ??
      (await budgets.reminder.reserve(m.tenantId, m.actorId));
    if (!granted) return "onboarding_reply_limited";
    await sendReserved(granted, () =>
      source === "install" ? installWelcome(false) : send(app, personal, TEAMS_WORK_ACCOUNT_TEXT),
    );
    return "work_account_notice_sent";
  }
  if (!teamsSelfServeSetupAvailable(deps.settings, m.tenantId)) return "setup_not_permitted";
  const card = await budget.reserve(m.tenantId, m.actorId);
  if (card) {
    await sendReserved(card, () =>
      source === "install"
        ? installWelcome(true)
        : sendTeamsOnboarding(
            app,
            m,
            "connect",
            proofLink(deps, m, null),
            deps.settings.teamsAppName,
          ),
    );
    return "connect_link_sent";
  }
  const reminder = await budgets.reminder.reserve(m.tenantId, m.actorId);
  if (!reminder) return "onboarding_reply_limited";
  await sendReserved(reminder, () =>
    // A reinstall still gets the whole welcome, with a fresh Connect button.
    source === "install" ? installWelcome(true) : send(app, personal, TEAMS_CONNECT_REMINDER_TEXT),
  );
  return "connect_reminder_sent";
}

/** Tells the installer's 1:1 chat that setup finished. */
export async function confirmTeamsSetup(
  app: App,
  conversation: NonNullable<TeamsLinkProof["conversation"]>,
): Promise<string | null> {
  return await send(
    app,
    {
      serviceUrl: conversation.serviceUrl,
      conversationId: conversation.id,
      threadId: null,
      botId: "",
    },
    TEAMS_SETUP_CONFIRMED_TEXT,
  );
}

export function experienceState(
  personal: boolean,
  i: TeamsInstallation | null,
  grant: { subjectId: string } | null,
  sharedConversations = false,
  unconnected?: { deps: ApiRouteDeps; tenantId: string },
): TeamsExperienceState {
  const setup =
    i?.active || !unconnected
      ? undefined
      : teamsSelfServeSetupAvailable(unconnected.deps.settings, unconnected.tenantId)
        ? ("connect" as const)
        : teamsWorkAccountRequired(unconnected.deps.settings, unconnected.tenantId)
          ? ("work_account" as const)
          : undefined;
  // Only an organization that isn't connected needs somewhere else to turn.
  const supportEmail = i?.active ? undefined : unconnected?.deps.settings.supportEmail;
  return {
    personal,
    installation: i?.active ? "active" : "unavailable",
    linked: Boolean(grant),
    sharedConversations,
    ...(setup ? { setup } : {}),
    ...(supportEmail ? { supportEmail } : {}),
    ...(unconnected
      ? {
          appName: unconnected.deps.settings.teamsAppName,
          workspaceRouting: unconnected.deps.settings.teamsWorkspaceRoutingEnabled,
        }
      : {}),
  };
}

/**
 * The welcome for someone who just added the bot for themselves. In an
 * organization that hasn't connected Opengeni, the installer instead gets the
 * way to connect it when they may (see replyToUnconnectedTeamsTenant).
 *
 * Teams may deliver one install several times, to any API replica, so the
 * install's welcome is claimed in the database first and sent at most once;
 * a reinstall is a new install and is welcomed again. The install never fails once a welcome may have arrived:
 * Teams is asked to redeliver it (503) only when nothing reached the person
 * and a retry can help, and then the claim is given back first. When the send
 * may have arrived (a timeout, a reset, a Teams 5xx), the claim is kept, so a
 * replica that stops between claiming and sending leaves that install without
 * a welcome rather than risk a second one.
 */
export async function welcomeTeamsInstall(
  deps: ApiRouteDeps,
  app: App,
  install: TeamsPersonalInstall,
): Promise<{ outcome: string; status: number }> {
  const claim = await claimTeamsWelcome(deps.db, install);
  if (!claim) return { outcome: "welcome_duplicate", status: 200 };
  const attempt = { sending: false, connected: true };
  let result: { outcome: string; delivered: boolean };
  try {
    result = await sendTeamsInstallWelcome(deps, app, install, attempt);
  } catch (error) {
    const failure = attempt.sending
      ? teamsSendFailure(error)
      : { refused: true, retry: true, throttled: false };
    const outcome = attempt.connected ? "welcome_failed" : "onboarding_reply_failed";
    if (!failure.refused) return { outcome, status: 200 };
    // A redelivery can only send once the claim is back; otherwise the claim
    // lapses at the end of its window.
    const released = await releaseTeamsWelcome(deps.db, claim).then(
      () => true,
      () => false,
    );
    return { outcome, status: failure.retry && released ? 503 : 200 };
  }
  if (result.delivered)
    await pruneTeamsWelcomes(deps.db).catch(() => {
      // Pruning is housekeeping; the next welcome tries again.
    });
  else
    await releaseTeamsWelcome(deps.db, claim).catch(() => {
      // The claim then lapses at the end of its window.
    });
  return { outcome: result.outcome, status: 200 };
}

/** What an organization that hasn't connected may have been sent. */
const UNCONNECTED_DELIVERED: ReadonlySet<TeamsUnconnectedOutcome> = new Set([
  "tenant_unavailable_notice_sent",
  "setup_link_sent",
  "connect_link_sent",
  "connect_reminder_sent",
  "work_account_notice_sent",
]);

async function sendTeamsInstallWelcome(
  deps: ApiRouteDeps,
  app: App,
  install: TeamsPersonalInstall,
  attempt: { sending: boolean; connected: boolean },
): Promise<{ outcome: string; delivered: boolean }> {
  const i = await getTeamsInstallation(deps.db, install.tenantId);
  const active = i?.active ? i : null;
  if (!active && install.actorId) {
    attempt.connected = false;
    attempt.sending = true;
    const outcome = await replyToUnconnectedTeamsTenant(
      deps,
      app,
      { ...install, actorId: install.actorId, personal: true },
      "install",
    );
    if (outcome !== "setup_not_permitted")
      return { outcome, delivered: UNCONNECTED_DELIVERED.has(outcome) };
    attempt.connected = true;
    attempt.sending = false;
  }
  // When Teams doesn't name who added the bot, offer linking; the link
  // command answers from the sender's own authenticated message either way.
  const grant =
    active && install.actorId ? await teamsIdentity(deps, active, install.actorId) : null;
  const state = {
    ...experienceState(
      true,
      active,
      grant,
      Boolean(active) && teamsSharedConversationsEnabled(deps, install.tenantId),
      { deps, tenantId: install.tenantId },
    ),
    ...(active && grant && install.actorId
      ? await teamsRoutingState(deps, active, {
          actorId: install.actorId,
          subjectId: grant.subjectId,
        })
      : {}),
  };
  attempt.sending = true;
  await sendTeamsWelcome(deps, app, install, state);
  return { outcome: "welcome_sent", delivered: true };
}
