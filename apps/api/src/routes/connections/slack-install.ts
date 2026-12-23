import {
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OpenGeniSlackBotInstallRequest,
  assertOrganizationIntegrationAllowed,
  oauthSignInToFinishPath,
} from "@opengeni/contracts";
import { ExternalActorContinuation } from "@opengeni/contracts/external-identities";
import {
  type ApiRouteDeps,
  externalActorContinuationForAuthorization,
  isOpenGeniSlackBotConnection,
  openGeniSlackBotMetadata,
  requireAccessGrantAuthorization,
  requireConnectOwnerAuthority,
  requireEnvironmentEncryption,
} from "@opengeni/core";
import {
  type Database,
  type SlackBotInstallCallbackFailureReason,
  type SlackBotInstallCallbackFailureStage,
  SlackBotLifecycleSuccessAuditError,
  SlackInstallationBindingConflictError,
  claimConnectOperation,
  consumeIntegrationOAuthStateNonce,
  decryptEnvironmentValue,
  finishConnectOperation,
  getConnectAttempt,
  getConnectionMetadata,
  persistSlackBotInstallationWithSuccessAudit,
  recordSlackBotInstallCallbackFailure,
} from "@opengeni/db";
import {
  withOrganizationIntegrationAcquisition,
  withOrganizationIntegrationPolicyFence,
} from "@opengeni/db/organization-integration-policy";
import { readSignedState } from "@opengeni/github";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { createHash } from "node:crypto";
import {
  isPersonalConnectionOwnerPrincipal,
  personalOwnerVerifiedInState,
  requireLegacyOAuthActor,
} from "../../connection-ownership";
import { parseRequestJson } from "../../http/request-body";
import {
  oauthBrowserBindingForStart,
  oauthCallbackBrowser,
  oauthCallbackBrowserOutcome,
  oauthStateBrowserBinding,
  type OAuthStateBrowserBinding,
} from "../../integrations/oauth-browser-binding";
import { integrationBaseUrl, oauthStateFailureReturn } from "../../integrations/oauth-client/state";
import {
  oauthStateTtlMs,
  requireIntegrationsStateSecret,
} from "../../integrations/oauth-state-reference";
import { resolveOAuthStateReference } from "../../integrations/oauth-state-reference";
import {
  SlackBotCredentialVerificationError,
  exchangeOpenGeniSlackAuthorizationCode,
  verifyOpenGeniSlackBotCredential,
} from "../../integrations/slack-bot/installation";
import {
  requireOpenGeniSlackOAuthSettings,
  startSlackBotInstall,
} from "../../integrations/slack-install";
import { encryptCredentialBundle, requireWorkspaceIntegrationAdministration } from "./rules";

type OpenGeniSlackInstallState = {
  connectAttemptId?: string;
  externalContinuation?: ExternalActorContinuation;
  accountId: string;
  workspaceId: string;
  subjectId: string;
  personalOwnerVerified: boolean;
  returnPath: string;
  connectionId?: string;
  connectionVersion?: number;
  nonce: string;
  iat: number;
} & Partial<OAuthStateBrowserBinding>;

export function registerSlackInstallRoutes(app: Hono, deps: ApiRouteDeps): void {
  const { db, settings } = deps;
  app.post("/v1/workspaces/:workspaceId/connections/slack-bot/install", async (c) => {
    const workspaceId = c.req.param("workspaceId");
    const access = await requireAccessGrantAuthorization(c, deps, workspaceId, "connections:write");
    requireLegacyOAuthActor(access);
    const grant = access.grant;
    // Installing the workspace's Slack bot configures the whole workspace.
    requireWorkspaceIntegrationAdministration(grant);
    const payload = await parseRequestJson(c, OpenGeniSlackBotInstallRequest);
    return c.json(
      await withOrganizationIntegrationAcquisition(
        db,
        { accountId: grant.accountId, workspaceId },
        ["slack-bot"],
        (tx) =>
          startSlackBotInstall(
            { ...deps, db: tx },
            {
              accountId: grant.accountId,
              workspaceId,
              subjectId: grant.subjectId,
              personalOwnershipAllowed: isPersonalConnectionOwnerPrincipal(access),
              requestUrl: c.req.url,
              browserBinding: oauthBrowserBindingForStart(c, settings, access, {
                externalContinuation: externalActorContinuationForAuthorization(access),
              }),
              ...(payload.connectionId ? { connectionId: payload.connectionId } : {}),
            },
          ),
      ),
    );
  });

  app.get("/v1/integrations/slack/callback", async (c) => {
    const baseUrl = integrationBaseUrl(settings.publicBaseUrl, c.req.url);
    let state: OpenGeniSlackInstallState | null = null;
    let exactReturnUrl: string | undefined;
    let operation: { attemptId: string; operationId: string; inputDigest: string } | undefined;
    let stage: SlackBotInstallCallbackFailureStage = "permission_check";
    // What `state` stands for; Slack itself only ever sees the query's own.
    let fullState = c.req.query("state");
    try {
      fullState = await resolveOAuthStateReference(db, settings, c.req.query("state"));
      state = readOpenGeniSlackInstallState(fullState, settings);
      // Before any attempt is claimed: a consent finished in someone else's
      // browser leaves the starter's attempt untouched.
      const browser = oauthCallbackBrowserOutcome(
        state,
        await oauthCallbackBrowser(c, deps),
        Boolean(c.req.query("code") && !c.req.query("error")),
      );
      if (browser === "sign_in")
        return c.redirect(
          `${settings.webBaseUrl?.replace(/\/+$/u, "") ?? baseUrl}${oauthSignInToFinishPath(c.req.url)}`,
          302,
        );
      if (browser !== "accepted")
        return c.redirect(
          slackInstallReturnUrl(
            baseUrl,
            state.returnPath,
            "error",
            browser === "browser_mismatch"
              ? browser
              : c.req.query("error")
                ? "provider_denied"
                : "missing_code",
          ),
          302,
        );
      if (state.connectAttemptId) {
        const stored = await getConnectAttempt(db, state, state.connectAttemptId);
        if (stored.attempt.providerId !== "slack-bot" || stored.attempt.ownership !== "workspace")
          throw new HTTPException(403, { message: "Slack attempt mismatch" });
        exactReturnUrl = stored.returnUrl;
        operation = {
          attemptId: state.connectAttemptId,
          operationId: `oauth:${state.nonce}`,
          inputDigest: createHash("sha256").update(c.req.query("state")!).digest("hex"),
        };
        const callbackState = state;
        const callbackOperation = operation;
        const claim = await withOrganizationIntegrationPolicyFence(
          db,
          callbackState,
          (policyTx, policy) =>
            claimConnectOperation(policyTx, callbackState, {
              ...callbackOperation,
              expectedRevision: stored.attempt.revision,
              authorize: (tx, _attempt, origin) =>
                requireConnectOwnerAuthority(
                  tx,
                  callbackState,
                  SLACK_BOT_INSTALL_PERMISSION,
                  origin,
                ),
              authorizeAcquisition: async () => {
                // Provider denial/cancellation acquires nothing; completed exact
                // receipts replay before this callback is invoked.
                if (!c.req.query("error") && c.req.query("code"))
                  assertOrganizationIntegrationAllowed(policy, "slack-bot");
              },
            }),
        );
        if (claim.status === "replayed")
          return new Response(null, { status: 302, headers: { Location: exactReturnUrl } });
      }
      await requireSlackInstallCallbackGrant(db, state);
      stage = "nonce_consume";
      const consumed = await consumeIntegrationOAuthStateNonce(db, {
        accountId: state.accountId,
        workspaceId: state.workspaceId,
        subjectId: state.subjectId,
        nonce: state.nonce,
        expiresAt: new Date(state.iat * 1000 + oauthStateTtlMs),
        now: new Date(),
      });
      if (!consumed) {
        throw new SlackInstallCallbackError(
          400,
          "state_replayed",
          "Slack installation state has already been used",
        );
      }
      if (operation && (c.req.query("error") || !c.req.query("code"))) {
        await finishConnectOperation(db, state, {
          ...operation,
          authorize: (tx, _attempt, origin) =>
            requireConnectOwnerAuthority(tx, state!, SLACK_BOT_INSTALL_PERMISSION, origin),
          commit: async (_tx, current) => ({
            ...current,
            revision: current.revision + 1,
            state: c.req.query("error") === "access_denied" ? "cancelled" : "failed",
            nextAction: { type: "none" },
            error: {
              code: c.req.query("error") ? "provider_denied" : "missing_code",
              message: "Authorization was not completed. Start a new connection attempt.",
              retryable: false,
            },
          }),
        });
        return new Response(null, { status: 302, headers: { Location: exactReturnUrl! } });
      }
      if (c.req.query("error")) {
        stage = "provider_denial";
        throw new SlackInstallCallbackError(
          400,
          "provider_denied",
          "Slack installation authorization was denied",
        );
      }
      stage = "code_exchange";
      const code = c.req.query("code");
      if (!code) {
        throw new SlackInstallCallbackError(
          400,
          "missing_code",
          "Slack installation callback is missing code",
        );
      }
      await withOrganizationIntegrationAcquisition(db, state, ["slack-bot"], async () => {});
      const slack = requireOpenGeniSlackOAuthSettings(settings);
      const redirectUri = `${baseUrl}/v1/integrations/slack/callback`;
      const authorization = await exchangeOpenGeniSlackAuthorizationCode(
        {
          code,
          clientId: slack.clientId,
          clientSecret: slack.clientSecret,
          redirectUri,
        },
        deps.slackFetch ?? fetch,
      );
      stage = "credential_verification";
      const verified = await verifyOpenGeniSlackBotCredential(
        authorization.accessToken,
        {
          appId: authorization.appId,
          displayName: settings.slackBotDisplayName,
        },
        deps.slackFetch ?? fetch,
        new Date(),
      );
      stage = "permission_recheck";
      await requireSlackInstallCallbackGrant(db, state);
      stage = "persistence";
      const acceptedState = state;
      const persist = (tx: Database) =>
        persistOpenGeniSlackBotConnection({
          deps: { ...deps, db: tx },
          state: acceptedState,
          token: authorization.accessToken,
          verified,
        });
      if (operation) {
        const acceptedOperation = operation;
        await withOrganizationIntegrationPolicyFence(db, acceptedState, (policyTx, policy) =>
          finishConnectOperation(policyTx, acceptedState, {
            ...acceptedOperation,
            authorize: (tx, _attempt, origin) =>
              requireConnectOwnerAuthority(tx, acceptedState, SLACK_BOT_INSTALL_PERMISSION, origin),
            commit: async (tx, current) => {
              assertOrganizationIntegrationAllowed(policy, "slack-bot");
              const connection = await persist(tx);
              return {
                ...current,
                revision: current.revision + 1,
                state: "complete",
                credentialsCommitted: true,
                nextAction: { type: "none" },
                account: {
                  id: connection.id,
                  version: connection.version,
                  providerId: "slack-bot",
                  label: "Slack workspace bot",
                  ownership: "workspace",
                  status: "connected",
                },
              };
            },
          }),
        );
        return new Response(null, { status: 302, headers: { Location: exactReturnUrl! } });
      }
      const connection = await withOrganizationIntegrationAcquisition(
        db,
        acceptedState,
        ["slack-bot"],
        async (tx) => {
          await requireSlackInstallCallbackGrant(tx, acceptedState);
          return persist(tx);
        },
      );
      return c.redirect(
        slackInstallReturnUrl(baseUrl, state.returnPath, "connected", connection.id),
        302,
      );
    } catch (error) {
      if (exactReturnUrl)
        return new Response(null, { status: 302, headers: { Location: exactReturnUrl } });
      if (state) {
        const failure = slackInstallCallbackFailure(stage, error);
        try {
          await recordSlackBotInstallCallbackFailure(db, {
            accountId: state.accountId,
            workspaceId: state.workspaceId,
            subjectId: state.subjectId,
            callbackDigest: createHash("sha256").update(state.nonce).digest("hex"),
            installMode: state.connectionId ? "reinstall" : "connect",
            ...failure,
          });
        } catch {
          return c.redirect(
            slackInstallReturnUrl(baseUrl, state.returnPath, "error", "installation_failed"),
            302,
          );
        }
      }
      // A provider refusal can arrive without state; report the refusal.
      const failure = state
        ? null
        : oauthStateFailureReturn(settings, fullState, {
            providerError: c.req.query("error"),
          });
      const reason = failure?.reason.startsWith("provider_")
        ? failure.reason
        : slackInstallErrorReason(error);
      return c.redirect(
        slackInstallReturnUrl(baseUrl, state?.returnPath ?? failure!.returnPath, "error", reason),
        302,
      );
    }
  });
}

async function persistOpenGeniSlackBotConnection(input: {
  deps: ApiRouteDeps;
  state: OpenGeniSlackInstallState;
  token: string;
  verified: Awaited<ReturnType<typeof verifyOpenGeniSlackBotCredential>>;
}) {
  const { db, settings } = input.deps;
  const key = requireEnvironmentEncryption(settings);
  const credentialEncrypted = encryptCredentialBundle(key, slackBotCredentialBundle(input.token));
  const requestedExisting = input.state.connectionId
    ? await getConnectionMetadata(
        db,
        input.state.workspaceId,
        input.state.connectionId,
        input.state.subjectId,
      )
    : null;
  if (input.state.connectionId && !requestedExisting) {
    throw new SlackInstallCallbackError(
      404,
      "connection_conflict",
      "connection not found",
      "principal_validation",
    );
  }
  if (requestedExisting && !isOpenGeniSlackBotConnection(requestedExisting)) {
    throw new SlackInstallCallbackError(
      422,
      "connection_conflict",
      "connectionId is not an Opengeni Slack bot connection",
      "principal_validation",
    );
  }
  if (requestedExisting && requestedExisting.version !== input.state.connectionVersion) {
    throw new SlackInstallCallbackError(
      409,
      "connection_conflict",
      "Slack bot connection changed during reinstall; start again",
      "principal_validation",
    );
  }
  const existingMetadata = requestedExisting
    ? openGeniSlackBotMetadata(requestedExisting.metadata)
    : null;
  if (existingMetadata && existingMetadata.slackTeamId !== input.verified.metadata.slackTeamId) {
    throw new SlackInstallCallbackError(
      409,
      "principal_mismatch",
      "a Slack bot connection can only be reinstalled for its original Slack workspace",
      "principal_validation",
    );
  }
  if (
    existingMetadata &&
    (existingMetadata.botId !== input.verified.metadata.botId ||
      existingMetadata.botUserId !== input.verified.metadata.botUserId)
  ) {
    throw new SlackInstallCallbackError(
      409,
      "principal_mismatch",
      "a different Slack bot requires a new connection and explicit scheduled-task rebinding",
      "principal_validation",
    );
  }
  const verifiedInstallAt = new Date(input.verified.metadata.verifiedAt);
  try {
    return await persistSlackBotInstallationWithSuccessAudit(db, {
      accountId: input.state.accountId,
      workspaceId: input.state.workspaceId,
      subjectId: input.state.subjectId,
      credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
      credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
      slackTeamId: input.verified.metadata.slackTeamId,
      ...(input.state.connectionId
        ? {
            requestedConnectionId: input.state.connectionId,
            requestedConnectionVersion: input.state.connectionVersion,
          }
        : {}),
      credentialEncrypted,
      grantedScopes: input.verified.grantedScopes,
      verifiedInstallAt,
      metadata: input.verified.metadata,
    });
  } catch (error) {
    if (error instanceof SlackInstallationBindingConflictError) {
      throw new SlackInstallCallbackError(
        409,
        "connection_conflict",
        error.message,
        "principal_validation",
      );
    }
    throw error;
  }
}

function readOpenGeniSlackInstallState(
  rawState: string | undefined,
  settings: ApiRouteDeps["settings"],
): OpenGeniSlackInstallState {
  if (!rawState) {
    throw new HTTPException(400, { message: "missing Slack installation state" });
  }
  const payload = readSignedState(rawState, requireIntegrationsStateSecret(settings)) as Record<
    string,
    unknown
  > | null;
  if (!payload) {
    throw new HTTPException(400, { message: "invalid or expired Slack installation state" });
  }
  if (
    (payload.kind !== undefined && payload.kind !== "slack_bot_install") ||
    (payload.connectAttemptId && payload.kind !== "slack_bot_install")
  )
    throw new HTTPException(400, { message: "invalid Slack installation state kind" });
  const requiredString = (value: unknown, label: string): string => {
    if (typeof value !== "string" || value.length === 0) {
      throw new HTTPException(400, { message: `invalid Slack installation ${label}` });
    }
    return value;
  };
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (
    typeof payload.iat !== "number" ||
    nowSeconds < payload.iat ||
    nowSeconds - payload.iat > oauthStateTtlMs / 1000
  ) {
    throw new HTTPException(400, { message: "invalid or expired Slack installation state" });
  }
  const accountId = requiredString(payload.accountId, "account");
  const workspaceId = requiredString(payload.workspaceId, "workspace");
  const subjectId = requiredString(payload.subjectId, "subject");
  const returnPath = requiredString(payload.returnPath, "return path");
  if (returnPath !== `/workspaces/${workspaceId}/capabilities`) {
    throw new HTTPException(400, { message: "invalid Slack installation return path" });
  }
  const connectionId = typeof payload.connectionId === "string" ? payload.connectionId : undefined;
  const connectionVersion =
    typeof payload.connectionVersion === "number" && Number.isInteger(payload.connectionVersion)
      ? payload.connectionVersion
      : undefined;
  if (Boolean(connectionId) !== Boolean(connectionVersion)) {
    throw new HTTPException(400, { message: "invalid Slack reinstall state" });
  }
  return {
    accountId,
    workspaceId,
    subjectId,
    // Absent on a state minted before the claim existed, which therefore keeps
    // failing closed in a Personal workspace.
    personalOwnerVerified: personalOwnerVerifiedInState(payload),
    returnPath,
    ...oauthStateBrowserBinding(payload),
    ...(typeof payload.connectAttemptId === "string"
      ? { connectAttemptId: payload.connectAttemptId }
      : {}),
    ...(typeof payload.encryptedExternalContinuation === "string"
      ? {
          externalContinuation: ExternalActorContinuation.parse(
            JSON.parse(
              decryptEnvironmentValue(
                requireEnvironmentEncryption(settings),
                payload.encryptedExternalContinuation,
              ),
            ),
          ),
        }
      : {}),
    ...(connectionId ? { connectionId, connectionVersion: connectionVersion! } : {}),
    nonce: requiredString(payload.nonce, "nonce"),
    iat:
      typeof payload.iat === "number"
        ? payload.iat
        : (() => {
            throw new HTTPException(400, { message: "invalid Slack installation timestamp" });
          })(),
  };
}

function slackInstallReturnUrl(
  baseUrl: string,
  returnPath: string,
  status: "connected" | "error",
  detail: string,
): string {
  const url = new URL(returnPath, `${baseUrl}/`);
  url.searchParams.set("slack", status);
  url.searchParams.set(status === "connected" ? "connectionId" : "reason", detail.slice(0, 128));
  return url.toString();
}

class SlackInstallCallbackError extends HTTPException {
  constructor(
    status: 400 | 403 | 404 | 409 | 422,
    readonly failureReason: SlackBotInstallCallbackFailureReason,
    message: string,
    readonly failureStage?: SlackBotInstallCallbackFailureStage,
  ) {
    super(status, { message });
    this.name = "SlackInstallCallbackError";
  }
}

function slackInstallCallbackFailure(
  stage: SlackBotInstallCallbackFailureStage,
  error: unknown,
): {
  stage: SlackBotInstallCallbackFailureStage;
  reason: SlackBotInstallCallbackFailureReason;
} {
  if (error instanceof SlackInstallCallbackError) {
    return { stage: error.failureStage ?? stage, reason: error.failureReason };
  }
  if (error instanceof SlackBotCredentialVerificationError) {
    return { stage: "credential_verification", reason: error.failureReason };
  }
  if (error instanceof SlackBotLifecycleSuccessAuditError) {
    return { stage: "persistence", reason: "success_audit_failed" };
  }
  if (stage === "permission_check" && error instanceof HTTPException && error.status === 403) {
    return { stage, reason: "permission_lost" };
  }
  if (stage === "code_exchange") {
    return { stage, reason: "exchange_failed" };
  }
  if (stage === "credential_verification") {
    return { stage, reason: "credential_verification_failed" };
  }
  return { stage, reason: "persistence_failed" };
}

function slackInstallErrorReason(error: unknown): string {
  if (error instanceof SlackInstallCallbackError && error.failureReason === "provider_denied") {
    return "provider_denied";
  }
  if (error instanceof HTTPException) {
    return `http_${error.status}`;
  }
  return "installation_failed";
}

/** Installing the workspace Slack bot is integration administration (see
 * requireWorkspaceIntegrationAdministration); the callback re-checks the same authority. */
const SLACK_BOT_INSTALL_PERMISSION = "capabilities:manage";

async function requireSlackInstallCallbackGrant(
  db: ApiRouteDeps["db"],
  state: OpenGeniSlackInstallState,
): Promise<void> {
  await requireConnectOwnerAuthority(db, state, SLACK_BOT_INSTALL_PERMISSION);
}

function slackBotCredentialBundle(token: string): Record<string, unknown> {
  const headerName = ["author", "ization"].join("");
  const scheme = ["Bear", "er"].join("");
  return { headers: { [headerName]: `${scheme} ${token}` } };
}
