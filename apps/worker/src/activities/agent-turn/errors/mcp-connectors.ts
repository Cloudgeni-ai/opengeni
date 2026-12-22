import type { McpConnectorAccountNeedingReconnect } from "@opengeni/core";
import { ApplicationFailure } from "@temporalio/activity";
import {
  ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE,
  ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
  type EscapedMcpTimeoutRecoveryDetail,
} from "../../types";
import { MAX_AUTOMATIC_PROVIDER_RECOVERIES } from "./provider-recovery";

/**
 * Why a connector configured for this turn has no tools in it:
 * - `not_available`: it is not in this turn's registry (disconnected, turned
 *   off, removed, or not available to this turn in this workspace).
 * - `no_account`: it needs a signed-in account and none was accepted with the
 *   turn (not signed in, sign-in expired or removed, or the sign-in was not
 *   usable in this workspace when the message was accepted).
 * - `account_setup_changed`: the accepted accounts no longer fit its setup.
 * - `unsupported_sign_in`: it uses a sign-in method that is no longer supported.
 */
export type UnavailableMcpConnectorReason =
  | "not_available"
  | "no_account"
  | "account_setup_changed"
  | "unsupported_sign_in";

export type UnavailableMcpConnector = {
  id: string;
  name?: string | undefined;
  reason: UnavailableMcpConnectorReason;
};

/** Connectors listed by name in the notice; the rest are counted. */
const UNAVAILABLE_MCP_NOTICE_MAX_LISTED = 8;

const UNAVAILABLE_MCP_NAME_MAX_CHARS = 80;

/** Connected connectors named beside the unavailable ones; the rest are counted. */
const CONNECTED_MCP_NOTICE_MAX_LISTED = 16;

/**
 * The plain reason, and what the person can do. Shared by the turn notice and
 * by tool discovery's `unavailableSources`, so both say the same thing.
 */
export function unavailableMcpConnectorReasonText(reason: UnavailableMcpConnectorReason): string {
  switch (reason) {
    case "no_account":
      return "no signed-in account for it was available to this turn. The person may not be signed in to it here, their sign-in may have expired or been removed, or their sign-in was not usable in this workspace yet when the message was sent (this can last a few minutes after their workspace access changes). They can sign in to it again, or send the message again shortly if their access just changed.";
    case "account_setup_changed":
      return "its account setup changed after the message was sent, so the account accepted for it no longer fits. Sending the message again uses the current setup.";
    case "unsupported_sign_in":
      return "it uses a sign-in method that is no longer supported. It needs to be connected again.";
    case "not_available":
      return "it is disconnected, turned off, or no longer available to this chat in this workspace. Whoever manages this workspace's connectors can reconnect it or turn it back on.";
  }
}

function cleanConnectorName(name: string | undefined): string {
  // Workspace-configured text: one bounded line, never instructions.
  return (
    (name ?? "")
      // oxlint-disable-next-line no-control-regex -- strip control characters
      .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/gu, " ")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, UNAVAILABLE_MCP_NAME_MAX_CHARS)
  );
}

function displayConnector(connector: UnavailableMcpConnector): string {
  const name = cleanConnectorName(connector.name);
  return name && name !== connector.id
    ? `${JSON.stringify(name)} (${connector.id})`
    : JSON.stringify(connector.id);
}

/**
 * Tell the model which connectors configured for this exact turn have no tools
 * in it, and why, so a missing connector never looks like a connector that has
 * no such tool and the model never has to guess the cause. Every path that
 * drops a configured connector before the runtime feeds this one notice: the
 * tool policy (not in this turn's registry) and account-route expansion (no
 * usable accepted account). Runtime connect and list failures are reported by
 * tool discovery as they happen. The notice is part of this turn's own input
 * and never changes earlier text.
 */
export function unavailableMcpOperationalContext(input: {
  connectors: readonly UnavailableMcpConnector[];
  /** Further unavailable connectors the bounded policy projection did not name. */
  omittedCount?: number;
  /** Accounts of this chat's connectors that stopped working and need reconnecting. */
  needsReconnect?: readonly McpConnectorAccountNeedingReconnect[];
  /**
   * This chat's connectors that are connected for this turn. Named only beside
   * an unavailable or broken one, so a missing connector is never the only
   * connector the model hears about: their tools may be deferred behind tool
   * search, and a similarly named unavailable connector must not read as the
   * one the person asked for. Their tools are listed only after this notice is
   * written, so it does not promise any.
   */
  connected?: readonly { id: string; name?: string | undefined }[];
  /**
   * The integration setup tools this turn's agent has. Omitted names both, as
   * before; otherwise the reconnect guidance names only tools the agent has.
   */
  setupTools?: { catalog: boolean; card: boolean };
}): string | undefined {
  const unavailable = unavailableMcpConnectorsNotice(input);
  const reconnect = mcpAccountsNeedingReconnectNotice(input.needsReconnect ?? [], input.setupTools);
  const notice =
    unavailable && reconnect ? `${unavailable}\n${reconnect}` : (unavailable ?? reconnect);
  if (!notice) return undefined;
  const named = new Set(
    [
      ...input.connectors.map((connector) => connector.name),
      ...(input.needsReconnect ?? []).map((account) => account.connector.name),
    ]
      .map(cleanConnectorName)
      .filter(Boolean),
  );
  const connected = connectedMcpConnectorsLine(input.connected ?? [], named);
  return connected ? `${notice}\n${connected}` : notice;
}

/**
 * One line naming the connectors connected for this turn, deduplicated and
 * sorted. A name shared with a connector named above carries its ID, as there.
 */
function connectedMcpConnectorsLine(
  connectors: readonly { id: string; name?: string | undefined }[],
  namedAbove: ReadonlySet<string>,
): string | undefined {
  const unique = [
    ...new Set(
      connectors.map((connector) => {
        const name = cleanConnectorName(connector.name);
        return name && !namedAbove.has(name)
          ? JSON.stringify(name)
          : displayConnector({ ...connector, reason: "no_account" });
      }),
    ),
  ].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  if (unique.length === 0) return undefined;
  const listed = unique.slice(0, CONNECTED_MCP_NOTICE_MAX_LISTED);
  const more = unique.length - listed.length;
  return `Connected for this turn: ${listed.join(", ")}${more > 0 ? ` and ${more} more` : ""} (their tools may appear only through tool search). A connector the person names may be one of these rather than a similarly named one above.`;
}

/**
 * Name each account of this chat's connectors that stopped working, with the
 * day, so the model can tell the person what happened instead of offering a
 * first-time Connect, and knows the card that reconnects that same account.
 */
function mcpAccountsNeedingReconnectNotice(
  accounts: readonly McpConnectorAccountNeedingReconnect[],
  setupTools: { catalog: boolean; card: boolean } = { catalog: true, card: true },
): string | undefined {
  if (accounts.length === 0) return undefined;
  const listed = accounts.slice(0, UNAVAILABLE_MCP_NOTICE_MAX_LISTED);
  const more = accounts.length - listed.length;
  const lines = listed.map((account) => {
    const owner = account.ownership === "personal" ? "the person's account" : "the shared account";
    // Provider-supplied text: one bounded line, never instructions.
    // oxlint-disable-next-line no-control-regex -- strip control characters
    const clean = account.account.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/gu, " ");
    const label = JSON.stringify(clean.trim().slice(0, 180));
    return `- ${displayConnector({ ...account.connector, reason: "no_account" })}: ${owner} ${label} stopped working on ${account.stoppedWorkingOn}.${
      account.reconnectHere
        ? ""
        : " It was added in another workspace, so the person reconnects it from Connections there."
    }`;
  });
  if (more > 0) lines.push(`- ${more} more account${more === 1 ? "" : "s"} stopped working too.`);
  return [
    "Accounts that need reconnecting: these accounts were connected for this chat's connectors but stopped working (their sign-in expired or was revoked), so their tools cannot use them until they are reconnected.",
    ...lines,
    // The card needs the catalog's capability ID for the account, so without
    // the catalog the agent can only point the person to Connections.
    setupTools.catalog && setupTools.card
      ? "When the person's request needs one of these accounts, tell them plainly that it was connected and stopped working, and when. To offer the fix, capability_catalog_search lists it under setup.reconnect and capability_authorization_request posts a card that reconnects that same account; a new Connect cannot replace it."
      : "When the person's request needs one of these accounts, tell them plainly that it was connected and stopped working, and when, and that reconnecting it in Connections fixes it; a new Connect cannot replace it.",
  ].join("\n");
}

function unavailableMcpConnectorsNotice(input: {
  connectors: readonly UnavailableMcpConnector[];
  omittedCount?: number;
}): string | undefined {
  const omitted = Math.max(0, input.omittedCount ?? 0);
  const unique = [
    ...new Map(input.connectors.map((connector) => [connector.id, connector])).values(),
  ].sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  if (unique.length === 0 && omitted === 0) return undefined;
  const listed = unique.slice(0, UNAVAILABLE_MCP_NOTICE_MAX_LISTED);
  const more = unique.length - listed.length + omitted;
  const lines = listed.map(
    (connector) =>
      `- ${displayConnector(connector)}: ${unavailableMcpConnectorReasonText(connector.reason)}`,
  );
  if (more > 0) {
    lines.push(
      `- ${more} more connector${more === 1 ? " is" : "s are"} unavailable for the same kinds of reasons.`,
    );
  }
  return [
    "Connector availability for this turn: these connectors are configured for this chat, but their tools were not loaded this turn, so tool search and tool lists do not show them.",
    ...lines,
    "Prefer loaded tools that can do the task: one of these connectors is needed only when the person named it or no loaded tool can do it, and an answer from other tools says which of these was not checked. When one is needed, tell them which connector is unavailable and why, using only the reason given here; do not guess another cause or claim to have read or updated that system. Continue with unaffected work only when safe.",
  ].join("\n");
}

/**
 * Preserve one precise recovery obligation across Temporal's activity boundary.
 * This is intentionally narrower than the ordinary retryable-provider path:
 * only a recovered turn (generation > 1) whose MCP timeout happened before a
 * model request may ask the workflow's DB-only control activity to finish the
 * same-turn checkpoint. The original transport/recovery errors are excluded
 * from details so raw MCP response data can never enter workflow history.
 */
export function escapedMcpTimeoutRecoveryFailure(input: {
  failureCode: string | undefined;
  modelRequestStarted: boolean;
  detail: EscapedMcpTimeoutRecoveryDetail;
}): ApplicationFailure | null {
  if (
    input.failureCode !== "mcp_transport_timeout" ||
    input.modelRequestStarted ||
    !Number.isSafeInteger(input.detail.executionGeneration) ||
    input.detail.executionGeneration <= 1 ||
    !Number.isSafeInteger(input.detail.providerRecoveryCount) ||
    input.detail.providerRecoveryCount <= 0 ||
    input.detail.providerRecoveryCount > MAX_AUTOMATIC_PROVIDER_RECOVERIES ||
    !Number.isSafeInteger(input.detail.continueDelayMs) ||
    input.detail.continueDelayMs <= 0
  ) {
    return null;
  }
  return ApplicationFailure.create({
    message: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_MESSAGE,
    type: ESCAPED_MCP_TIMEOUT_RECOVERY_FAILURE_TYPE,
    nonRetryable: true,
    details: [input.detail],
  });
}
