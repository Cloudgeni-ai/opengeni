import { createHash } from "node:crypto";
import { htmlPageResponse } from "../http/html-page-security";
import { z } from "zod";
import { HTTPException } from "hono/http-exception";
import { oauthSignInToFinishPath } from "@opengeni/contracts";
import { ApiHttpError } from "../http/api-error";
import type { ConnectAdvance, ConnectAttempt } from "@opengeni/contracts/connect";
import {
  bindAuthorizedGitHubInstallationRepositories,
  deleteGitHubInstallationBinding,
  finishConnectOperation,
  getConnectAttempt,
  listGitHubInstallationAccessForWorkspace,
  type ConnectActorScope,
  type ConnectOperationAuthorization,
} from "@opengeni/db";
import {
  authorizeGitHubInstallationBinding,
  createSignedState,
  discoverGitHubInstallationBindingCandidates,
  githubAppMissingSettings,
  githubOAuthAuthorizeUrl,
  readSignedState,
} from "@opengeni/github";
import { eventRouteSecret, type ApiRouteDeps, type PreparedConnectOperation } from "@opengeni/core";
import { requireConnectOwnerAuthority } from "@opengeni/core";
import { claimOAuthAcquisition, finishOAuthAcquisition } from "./oauth-client/acquisition";
import { integrationBaseUrl } from "./oauth-client/state";
import {
  oauthCallbackBrowserOutcome,
  oauthStateBrowserBinding,
  type OAuthCallbackBrowser,
  type OAuthStateBrowserBinding,
} from "./oauth-browser-binding";
import {
  isConsistentGitHubBindingCandidates,
  isConsistentGitHubBindingProof,
} from "./github-installation-proof";
import { githubConnectFailureHtml } from "../routes/github-browser-pages";
import { connectOwnerStateFields } from "../connection-ownership";
import { requestGitHubInstallationRepositorySync } from "../github-installation-sync";
import { readGitHubInstallationForRepair } from "../github-access";

const stateSchema = z.object({
  kind: z.literal("github_app_connect"),
  accountId: z.string().uuid(),
  workspaceId: z.string().uuid(),
  subjectId: z.string().min(1),
  personalOwnerVerified: z.boolean(),
  connectAttemptId: z.string().uuid(),
  phase: z.enum(["discover", "install", "bind"]),
  installationId: z.number().int().positive().safe().optional(),
  providerId: z.literal("github-app").default("github-app"),
  // Absent on a state signed before the browser check existed.
  browserProof: z.enum(["cookie", "session", "none"]).optional(),
  browserBinding: z.string().optional(),
  nonce: z.string().min(1),
  iat: z.number().int(),
});
type State = z.infer<typeof stateSchema>;
const lifetimeMs = 10 * 60_000;

export function isGitHubAppConnectState(deps: ApiRouteDeps, raw: string | undefined): boolean {
  return !!raw && readSignedState(raw, deps.githubStateSecret)?.kind === "github_app_connect";
}

type GitHubConnectScope = ConnectActorScope & { personalOwnerVerified: boolean };
function callbackAuthority(scope: GitHubConnectScope): ConnectOperationAuthorization {
  return async (tx, _attempt, origin) => {
    const actor = { ...scope, ...(origin ? { externalContinuation: origin } : {}) };
    await requireConnectOwnerAuthority(tx, actor, "github:manage", origin);
  };
}

export function githubAppConnectNavigation(
  deps: ApiRouteDeps,
  scope: GitHubConnectScope,
  attemptId: string,
  requestUrl: string,
  /** Undefined only while finishing a state signed before the browser check existed. */
  browserBinding: OAuthStateBrowserBinding | undefined,
  phase: State["phase"] = "discover",
  installationId?: number,
) {
  const settings = deps.settings;
  const missing = githubAppMissingSettings(settings);
  if (missing.length || !settings.githubAppSlug?.trim())
    throw new HTTPException(503, { message: "GitHub App is not configured" });
  const state = createSignedState(deps.githubStateSecret, {
    kind: "github_app_connect",
    ...connectOwnerStateFields(scope, scope.personalOwnerVerified),
    connectAttemptId: attemptId,
    phase,
    providerId: "github-app",
    ...browserBinding,
    ...(installationId ? { installationId } : {}),
  });
  const url =
    phase === "install"
      ? `https://github.com/apps/${encodeURIComponent(settings.githubAppSlug.trim())}/installations/new?state=${encodeURIComponent(state)}`
      : githubOAuthAuthorizeUrl({
          clientId: settings.githubClientId!.trim(),
          state,
          redirectUri: `${integrationBaseUrl(deps.settings.publicBaseUrl, requestUrl)}/v1/github/oauth/callback`,
        });
  return { authorizationUrl: url, expiresAt: new Date(Date.now() + lifetimeMs).toISOString() };
}

/** The Connect account id of a linked installation, as a completed attempt names it. */
const repairAccountIdPattern = /^github-installation:([1-9][0-9]{0,15})$/u;

/**
 * Repair of one linked installation starts at its own fix instead of the
 * account chooser: one uninstalled on GitHub goes straight to installing the
 * app again; any other goes straight to its owner's sign-in for that
 * installation. When GitHub was asked and didn't answer, no attempt starts: a
 * retryable 503 `upstream_unavailable` with `details.code:
 * "provider_unreachable"`. When the installation can't be checked for another
 * reason (a host without `getInstallation`, an App configuration or auth
 * error), the account chooser opens as before.
 */
export async function githubAppRepairNavigation(
  deps: ApiRouteDeps,
  scope: GitHubConnectScope,
  attemptId: string,
  requestUrl: string,
  browserBinding: OAuthStateBrowserBinding,
  reconnectAccountId: string,
) {
  const installationId = Number(repairAccountIdPattern.exec(reconnectAccountId)?.[1]);
  if (!Number.isSafeInteger(installationId))
    throw new HTTPException(422, { message: "Repair names a linked GitHub installation" });
  const repair = await readGitHubInstallationForRepair(deps, scope.workspaceId, installationId);
  if (!repair)
    throw new HTTPException(409, {
      message: "This GitHub installation is no longer linked to the workspace",
    });
  // GitHub didn't answer: the fix is unknown, so nothing starts. The person
  // checks again rather than landing in a generic account chooser.
  if (repair.live === undefined && repair.unreachable)
    throw new ApiHttpError(503, {
      code: "upstream_unavailable",
      message: "GitHub couldn't be reached. Check again.",
      retryable: true,
      outcomeUnknown: false,
      details: { code: "provider_unreachable", provider: "github" },
    });
  // Gone on GitHub: install the app again. Unknown without an outage (the
  // host can't ask, or the App's own configuration failed): the account
  // chooser covers both a reinstall and an owner sign-in. Otherwise: that
  // installation's owner sign-in.
  const phase = repair.live === null ? "install" : repair.live === undefined ? "discover" : "bind";
  const navigation = githubAppConnectNavigation(
    deps,
    scope,
    attemptId,
    requestUrl,
    browserBinding,
    phase,
    phase === "bind" ? installationId : undefined,
  );
  return {
    ...navigation,
    account: {
      id: reconnectAccountId,
      providerId: "github-app",
      label: repair.stored.accountLogin ?? `GitHub installation ${installationId}`,
      ownership: "workspace" as const,
      status: "auth_needed" as const,
    },
  };
}

export function prepareGitHubAppConnectAction(
  deps: ApiRouteDeps,
  scope: GitHubConnectScope,
  requestUrl: string,
  browserBinding: OAuthStateBrowserBinding,
  attempt: ConnectAttempt,
  action: ConnectAdvance,
): PreparedConnectOperation {
  let phase: State["phase"] = "discover";
  let installationId: number | undefined;
  if (action.type === "account") {
    if (
      attempt.nextAction.type !== "select_account" ||
      !attempt.nextAction.accounts.some((account) => account.id === action.accountId)
    )
      throw new HTTPException(409, {
        message: "Choose an installation from the current discovery",
      });
    if (action.accountId === "new") phase = "install";
    else {
      phase = "bind";
      installationId = z.coerce.number().int().positive().safe().parse(action.accountId);
    }
  } else if (action.type !== "retry" || attempt.state !== "connected_but_incomplete") {
    throw new HTTPException(422, {
      message: "Choose an installation or retry after owner approval",
    });
  }
  const navigation = githubAppConnectNavigation(
    deps,
    scope,
    attempt.id,
    requestUrl,
    browserBinding,
    phase,
    installationId,
  );
  return {
    commit: async (_tx, current) => ({
      ...current,
      error: undefined,
      revision: current.revision + 1,
      state: "requires_user_action",
      nextAction: { type: "authorize", url: navigation.authorizationUrl },
    }),
  };
}

/** Three separate authority boundaries: the signed attempt with its current
 * stored origin, fresh GitHub owner proof, and, for the two stages that read or
 * link that owner's installations, the browser that started the attempt
 * (oauth-browser-binding.ts). The install stage links nothing and only leads to
 * the owner stage, so it needs no browser proof of its own. */
export async function completeGitHubAppConnect(
  deps: ApiRouteDeps,
  input: {
    state?: string | undefined;
    code?: string | undefined;
    installationId?: string | undefined;
    setupAction?: string | undefined;
    error?: string | undefined;
    /** What the callback request proves about its browser; see oauth-browser-binding.ts. */
    browser?: OAuthCallbackBrowser | undefined;
    /** The browser was refused or must sign in first: keep this response. */
    onBrowserRefused?: (() => void) | undefined;
    requestUrl: string;
  },
): Promise<Response> {
  let destination: string | undefined;
  const home = (
    deps.settings.webBaseUrl ?? integrationBaseUrl(deps.settings.publicBaseUrl, input.requestUrl)
  ).replace(/\/+$/u, "");
  try {
    const state = stateSchema.parse(readSignedState(input.state ?? "", deps.githubStateSecret));
    if (state.phase !== "install") {
      const browser = oauthCallbackBrowserOutcome(
        { subjectId: state.subjectId, ...oauthStateBrowserBinding(state) },
        input.browser,
        Boolean(input.code && !input.error),
      );
      if (browser !== "accepted") {
        input.onBrowserRefused?.();
        return browser === "sign_in"
          ? new Response(null, {
              status: 302,
              headers: { Location: `${home}${oauthSignInToFinishPath(input.requestUrl)}` },
            })
          : htmlPageResponse(
              githubConnectFailureHtml(
                browser === "browser_mismatch"
                  ? "browser_mismatch"
                  : input.error === "access_denied"
                    ? "cancelled"
                    : "failed",
                `${home}/`,
              ),
              { status: 400 },
            );
      }
    }
    const age = Date.now() - state.iat * 1000;
    if (age < 0 || age >= lifetimeMs) throw new Error("Expired GitHub connection state");
    const stored = await getConnectAttempt(deps.db, state, state.connectAttemptId);
    if (stored.attempt.providerId !== state.providerId || stored.attempt.ownership !== "workspace")
      throw new Error("GitHub attempt mismatch");
    // Reject obsolete browser stages before committing an operation claim.
    // Otherwise a valid older callback could strand the current stage in-flight.
    // Completed callbacks still navigate home without repeating provider work.
    const authorize: ConnectOperationAuthorization = async (tx, attempt, origin) => {
      await callbackAuthority(state)(tx, attempt, origin);
      destination = stored.returnUrl;
    };
    const acquiring =
      !input.error && (state.phase === "install" ? input.setupAction !== "request" : !!input.code);
    const operation = {
      attemptId: state.connectAttemptId,
      operationId: `github:${state.nonce}`,
      inputDigest: createHash("sha256").update(input.state!).digest("hex"),
      authorize,
    };
    const claim = await claimOAuthAcquisition(
      deps.db,
      state,
      {
        ...operation,
        expectedRevision: stored.attempt.revision,
        authorizeAcquisition: async (tx, current) => {
          if (
            current.nextAction.type !== "authorize" ||
            new URL(current.nextAction.url).searchParams.get("state") !== input.state
          )
            throw new Error("Stale GitHub setup stage");
        },
      },
      state.providerId,
      acquiring,
    );
    // Recover a repeated install callback only while its next stage is still
    // current. A completed/superseded attempt returns home without reopening OAuth.
    if (
      claim.status === "replayed" &&
      state.phase === "install" &&
      claim.attempt.revision === stored.attempt.revision &&
      claim.attempt.nextAction.type === "authorize"
    )
      return new Response(null, {
        status: 302,
        headers: { Location: claim.attempt.nextAction.url },
      });
    if (claim.status !== "replayed") {
      const provider = deps.githubAppApi;
      const settings = deps.settings;
      let prepared: PreparedConnectOperation;
      let boundInstallationId: number | null = null;
      if (input.error || (state.phase !== "install" && !input.code)) {
        prepared = {
          commit: async (_tx, current) => ({
            ...current,
            revision: current.revision + 1,
            state: input.error === "access_denied" ? "cancelled" : "failed",
            nextAction: { type: "none" },
            error: {
              code: "authorization_not_completed",
              message: "Authorization was not completed. Start a new attempt.",
              retryable: false,
            },
          }),
        };
      } else if (state.phase === "install") {
        if (input.setupAction === "request")
          prepared = {
            commit: async (_tx, current) => ({
              ...current,
              revision: current.revision + 1,
              state: "connected_but_incomplete",
              nextAction: { type: "none" },
              error: {
                code: "owner_approval_pending",
                message:
                  "Request sent. GitHub asked your organization owners to approve Opengeni. After an owner approves, an owner of the organization connects it here.",
                retryable: true,
              },
            }),
          };
        else {
          const installationId = z.coerce
            .number()
            .int()
            .positive()
            .safe()
            .parse(input.installationId);
          const navigation = githubAppConnectNavigation(
            deps,
            state,
            state.connectAttemptId,
            input.requestUrl,
            oauthStateBrowserBinding(state),
            "bind",
            installationId,
          );
          prepared = {
            commit: async (_tx, current) => ({
              ...current,
              revision: current.revision + 1,
              state: "requires_user_action",
              nextAction: { type: "authorize", url: navigation.authorizationUrl },
            }),
          };
        }
      } else if (state.phase === "discover") {
        const candidates = provider
          ? await provider.discoverInstallationBindingCandidates?.({ code: input.code! })
          : await discoverGitHubInstallationBindingCandidates(settings, { code: input.code! });
        if (!candidates || !isConsistentGitHubBindingCandidates(candidates))
          throw new Error("Provider cannot prove installation candidates");
        prepared =
          candidates.length > 99
            ? {
                commit: async (_tx, current) => ({
                  ...current,
                  revision: current.revision + 1,
                  state: "failed",
                  nextAction: { type: "none" },
                  error: {
                    code: "installation_selection_limit",
                    message:
                      "This account exceeds the 99-installation Connect chooser limit; no installations were omitted or bound.",
                    retryable: false,
                  },
                }),
              }
            : {
                commit: async (_tx, current) => ({
                  ...current,
                  revision: current.revision + 1,
                  state: "account_selection",
                  nextAction: {
                    type: "select_account",
                    accounts: [
                      ...candidates.map(({ installation }) => ({
                        id: String(installation.installationId),
                        providerId: state.providerId,
                        label: installation.accountLogin!,
                        ownership: "workspace" as const,
                        status: "connected" as const,
                      })),
                      {
                        id: "new",
                        providerId: state.providerId,
                        label: "Install on another GitHub account",
                        ownership: "workspace",
                        status: "connected",
                      },
                    ],
                  },
                }),
              };
      } else {
        const installationId = z.number().int().positive().safe().parse(state.installationId);
        const proof = provider
          ? await provider.authorizeInstallationBinding?.({ code: input.code!, installationId })
          : await authorizeGitHubInstallationBinding(settings, {
              code: input.code!,
              installationId,
            });
        if (!proof || !isConsistentGitHubBindingProof(proof, installationId))
          throw new Error("GitHub owner proof unavailable");
        const checkedAt = new Date();
        prepared = {
          commit: async (tx, current) => {
            const bound = await bindAuthorizedGitHubInstallationRepositories(tx, {
              accountId: state.accountId,
              workspaceId: state.workspaceId,
              installationId,
              githubAccountId: proof.installation.accountId,
              accountLogin: proof.installation.accountLogin,
              accountType: proof.installation.accountType,
              linkedBySubjectId: state.subjectId,
              githubActorId: proof.actorId,
              githubActorLogin: proof.actorLogin,
              authorityKind: proof.authorityKind,
              authorityCheckedAt: checkedAt,
              authorityExpiresAt: new Date(state.iat * 1000 + lifetimeMs),
              authorityNonce: state.nonce,
              repositoryIds: proof.repositories.map((repo) => repo.id),
              eventRouteSecret: eventRouteSecret(deps.settings),
            });
            if (!bound) throw new Error("GitHub binding proof already consumed");
            // A repair that installed the app again replaces the binding it
            // repaired: GitHub keeps one installation of an App per account.
            const repaired = Number(repairAccountIdPattern.exec(current.account?.id ?? "")?.[1]);
            if (Number.isSafeInteger(repaired) && repaired !== installationId) {
              const previous = (
                await listGitHubInstallationAccessForWorkspace(tx, state.workspaceId)
              ).find((binding) => binding.installationId === repaired);
              if (previous && previous.githubAccountId === proof.installation.accountId) {
                // The approvals chosen for it move to the new installation,
                // never over a choice already made there, keeping who set them.
                await deleteGitHubInstallationBinding(tx, {
                  accountId: state.accountId,
                  workspaceId: state.workspaceId,
                  installationId: repaired,
                  replacedByInstallationId: installationId,
                  eventRouteSecret: eventRouteSecret(deps.settings),
                  audit: { subjectId: state.subjectId, source: "app", principalKind: null },
                });
              }
            }
            boundInstallationId = installationId;
            return {
              ...current,
              revision: current.revision + 1,
              state: "complete",
              nextAction: { type: "none" },
              account: {
                id: `github-installation:${installationId}`,
                providerId: "github-app",
                label: proof.installation.accountLogin!,
                ownership: "workspace",
                status: "connected",
              },
            };
          },
        };
      }
      const completed = acquiring
        ? await finishOAuthAcquisition(
            deps.db,
            state,
            { ...operation, commit: prepared.commit },
            state.providerId,
          )
        : await finishConnectOperation(deps.db, state, { ...operation, commit: prepared.commit });
      // The owner's proof read GitHub's list before the bind; catch up on any
      // change GitHub made since, once the bind is committed.
      if (boundInstallationId !== null && completed.state === "complete")
        void requestGitHubInstallationRepositorySync(deps, boundInstallationId);
      // Installation is only the first half of consent. Keep this browser on
      // the exact authorization stage committed above; polling still waits for
      // the final owner proof before reporting connection completion.
      if (state.phase === "install" && completed.nextAction.type === "authorize")
        return new Response(null, { status: 302, headers: { Location: completed.nextAction.url } });
    }
  } catch {
    // Preserve unknown outcomes; never replay provider authorization to recover.
    // This is browser navigation (usually the Connect popup), so explain the
    // stale or reused link on a page instead of returning a JSON body.
    if (!destination) {
      return htmlPageResponse(githubConnectFailureHtml("expired", `${home}/`), { status: 400 });
    }
  }
  return new Response(null, { status: 302, headers: { Location: destination! } });
}
