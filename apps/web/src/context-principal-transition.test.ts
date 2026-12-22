import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { moduleSource, sourceUnit } from "../../../packages/testing/src/module-source";

import {
  beginWorkspaceOperation,
  beginWorkspaceTransition,
  invalidateWorkspaceTransition,
  ownsWorkspaceOperation,
  settleWorkspaceOperation,
} from "@opengeni/react/app/lib/workspace-transition";

// The web shell (context.tsx) composes the shared state machine (app-state.tsx).
const contextSource = [
  await Bun.file(`${import.meta.dir}/context.tsx`).text(),
  moduleSource("packages/react/src/app/app-state.tsx"),
].join("\n");
const sessionListSource = moduleSource("packages/react/src/app/components/rail/session-list.tsx");
const transcriptionSettingsSource = await Bun.file(
  `${import.meta.dir}/../../../packages/react/src/app/components/transcription-settings.tsx`,
).text();
const workspaceSettingsSource = await Bun.file(
  `${import.meta.dir}/routes/workspace-settings.tsx`,
).text();
const rigDetailSource = await Bun.file(`${import.meta.dir}/routes/rig-detail.tsx`).text();
const slackIntegrationSource = await Bun.file(
  `${import.meta.dir}/components/capabilities/use-slack-integration.tsx`,
).text();

/** One function or hook of the shell, wherever its neighbours live. */
const sourceOf = (start: string) => sourceUnit(contextSource, start);

describe("principal transition contract", () => {
  test("shared console queries follow the client replaced on every identity change", () => {
    const memo = contextSource.indexOf("const client = useMemo(() => {");
    expect(memo).toBeGreaterThanOrEqual(0);
    const wiring = contextSource.indexOf("useConsoleSharedQueries(client);", memo);
    expect(wiring).toBeGreaterThan(memo);
    // The client is recreated per access-key version (the identity fence).
    expect(contextSource.slice(memo, wiring)).toContain(
      "[accessKeyVersion, createOpenGeniClient, sessionChannelProjectionAuthority]",
    );
  });

  test("every credential and managed-principal mutation uses the complete invalidation seam", () => {
    expect(sourceOf("function saveAccessKey()")).toContain("invalidatePrincipalWorkspaceState();");
    expect(sourceOf("function forgetAccessKey()")).toContain(
      "invalidatePrincipalWorkspaceState();",
    );
    expect(sourceOf("async function handleManagedAuth(")).toContain(
      "invalidatePrincipalWorkspaceState({",
    );
    expect(sourceOf("async function handleManagedSignOut()")).toContain(
      "invalidatePrincipalWorkspaceState();",
    );

    const invalidation = sourceOf("const invalidatePrincipalWorkspaceState");
    expect(invalidation).toContain("invalidatePrincipalTransition(");
    expect(invalidation).toContain("slackLink.clear()");
    expect(invalidation).toContain("options?.preservePendingSlackLink !== true");
    expect(invalidation).toContain("managedSelfContextIdentityRef.current = null");
    expect(invalidation).toContain("setManagedSelfContext(null)");
    expect(invalidation).toContain("resetWorkspaceState(null, true)");

    const reset = sourceOf("const resetWorkspaceState");
    for (const requiredFence of [
      "activeCreateOperation.current = null",
      "pendingCreateAttempt.current = null",
      "githubRefreshId.current += 1",
      "mcpRefreshId.current += 1",
      "setManualRepos([])",
      "setSelectedRepoIds(new Set())",
      "setSelectedCapabilityToolIds(new Set())",
      "seenCapabilityToolIds.current = new Set()",
      "appliedWorkspaceToolDefaultsKey.current = null",
      "setWorkspaceStateOwnerId(workspaceId)",
      "sessionChannelProjectionAuthority.clearWorkspace(previousWorkspaceId)",
    ]) {
      expect(reset).toContain(requiredFence);
    }
  });

  test("only managed sign-in may preserve the raw scrubbed Slack continuation", () => {
    const managedAuth = sourceOf("async function handleManagedAuth(");
    expect(managedAuth).toContain("preservePendingSlackLink: preserveSlackLinkForManagedAuth(");
    expect(managedAuth).toContain("slackLink.phase()");

    for (const unrelatedTransition of [
      sourceOf("function saveAccessKey()"),
      sourceOf("function forgetAccessKey()"),
      sourceOf("async function handleManagedSignOut()"),
    ]) {
      expect(unrelatedTransition).not.toContain("preservePendingSlackLink");
    }
  });

  test("access bootstrap is synchronously fenced by principal generation", () => {
    const bootstrap = sourceOf("export function useAppBootstrap(");
    const accessLoad = bootstrap.slice(bootstrap.indexOf("void Promise.all(["));
    expect(accessLoad).toContain(
      "ownsPrincipalTransition(principalTransitionIdentity.current, acceptedPrincipal)",
    );
    expect(accessLoad.indexOf("ownsPrincipalTransition(")).toBeLessThan(
      accessLoad.indexOf("setAccessContext(context)"),
    );
    expect(accessLoad.indexOf("ownsPrincipalTransition(")).toBeLessThan(
      accessLoad.indexOf("setAccessError(presentation)"),
    );
  });

  test("browser actor changes unmount the old routed tree before transport rotation", () => {
    const transition = sourceOf("async function handleBrowserActorTransition(");
    expect(transition).toContain("flushSync(() => {");
    expect(transition.indexOf("flushSync(() => {")).toBeLessThan(
      transition.indexOf("configureManagedActorEpoch("),
    );
    expect(transition.indexOf("if (transition.to === null) return;")).toBeLessThan(
      transition.indexOf("const acceptedPrincipal"),
    );
    expect(transition).toContain(
      'if (transition.to.selectedSlotId === null || transition.to.state !== "ready")',
    );
    expect(transition.indexOf('await navigate({ to: "/", replace: true });')).toBeGreaterThan(
      transition.indexOf("if (transition.to === null) return;"),
    );
    expect(transition.indexOf('await navigate({ to: "/", replace: true });')).toBeLessThan(
      transition.indexOf("const acceptedPrincipal"),
    );
    for (const requiredClear of [
      "invalidatePrincipalWorkspaceState();",
      "setAuthSession(undefined);",
      "setAccessContext(null);",
      "setWorkspaces([]);",
    ]) {
      expect(transition.indexOf(requiredClear)).toBeGreaterThan(
        transition.indexOf("flushSync(() => {"),
      );
      expect(transition.indexOf(requiredClear)).toBeLessThan(
        transition.indexOf("configureManagedActorEpoch("),
      );
    }
    expect(transition.indexOf("setAccessKeyVersion((version) => version + 1);")).toBeGreaterThan(
      transition.indexOf("configureManagedActorEpoch("),
    );
  });

  test("all remaining root workspace and session mutations use the invocation fence", () => {
    const sections = [
      sourceOf("async function createWorkspace("),
      sourceOf("async function renameWorkspace("),
      sourceOf("async function setWorkspaceInferenceControl("),
      sourceOf("const refreshWorkspace = useCallback"),
      sourceOf("async function updateWorkspaceSettings("),
      sourceOf("async function setWorkspaceDefaultRig("),
      sourceOf("async function updateSessionTitle("),
      sourceOf("async function updateSessionPin("),
      sourceOf("async function deleteWorkspace("),
    ];
    for (const section of sections) {
      expect(section).toContain("runCurrentTransitionInvocation({");
    }
  });

  test("workspace deletion wires authoritative end-state reconciliation", () => {
    const deletion = sourceOf("async function deleteWorkspace(");
    expect(deletion).toContain("deleteWorkspaceWithReconciliation({");
    expect(deletion).toContain("client.deleteWorkspace(workspaceId)");
    expect(deletion).toContain("client.getWorkspace(workspaceId)");
  });

  test("mutation callers do not toast, refresh, or announce stale results", () => {
    expect(workspaceSettingsSource).toContain(
      "await context.setWorkspaceInferenceControl(workspaceId, action)",
    );
    expect(transcriptionSettingsSource).toContain(
      "const updated = await context.updateWorkspaceSettings(workspaceId",
    );
    expect(sessionListSource).toContain(
      "const acceptedTransition = context.captureWorkspaceInvocation(target.workspaceId)",
    );
    expect(sessionListSource).toContain(
      "if (!context.ownsWorkspaceInvocation(target.workspaceId, acceptedTransition)) return null",
    );
    expect(workspaceSettingsSource).toContain(
      "const acceptedTransition = captureWorkspaceInvocation(workspaceId)",
    );
    expect(rigDetailSource).toContain(
      "const acceptedTransition = context.captureWorkspaceInvocation(workspaceId)",
    );
    expect(slackIntegrationSource).toContain(
      "const acceptedTransition = context.captureWorkspaceInvocation(workspaceId)",
    );
  });

  test("an old-credential create cannot install after same-route principal replacement", () => {
    const original = beginWorkspaceTransition({ workspaceId: null, revision: 0 }, "workspace-a");
    const started = beginWorkspaceOperation(0, original.identity);

    // Access-key replacement, sign-out, and sign-in all run this same forced
    // invalidation before the route is rebound to the new principal.
    const invalidated = invalidateWorkspaceTransition(original.identity);
    const rebound = beginWorkspaceTransition(invalidated, "workspace-a");
    const active = null;

    expect(ownsWorkspaceOperation(active, rebound.identity, started.operation, "workspace-a")).toBe(
      false,
    );
    expect(settleWorkspaceOperation(active, started.operation)).toEqual({
      active: null,
      settledCurrent: false,
    });
  });

  test("session creation and MCP refresh consume the shared transition fences", () => {
    const startSession = sourceOf("async function startSession(");
    expect(startSession).toContain("beginWorkspaceOperation(");
    expect(startSession).toContain("activeCreateOperation.current = operation");
    expect(startSession.match(/ownsWorkspaceOperation\(/g)).toHaveLength(2);
    expect(startSession.indexOf("options?.onFailure?.(")).toBeGreaterThan(
      startSession.lastIndexOf("ownsWorkspaceOperation("),
    );
    expect(startSession).toContain(
      "settleWorkspaceOperation(activeCreateOperation.current, operation)",
    );

    const refreshMcp = sourceOf("const refreshWorkspaceMcpServers");
    expect(refreshMcp).toContain("runCurrentWorkspaceRequest({");
    expect(refreshMcp).toContain("currentRequestId: () => mcpRefreshId.current");
  });

  test("every asynchronous GitHub mutation is invocation-bound before UI effects", () => {
    const refresh = sourceOf("const refreshGitHub = useCallback(");
    expect(refresh).toContain("const acceptedTransition = workspaceTransitionIdentity.current");
    expect(refresh).toContain("!ownsRefresh()");

    const manifest = sourceOf("async function startGitHubAppManifestFlow");
    expect(manifest).toContain("runCurrentWorkspaceOperation({");
    expect(manifest.indexOf("ownsWorkspaceOperation(")).toBeLessThan(
      manifest.indexOf("submitGitHubManifest("),
    );

    const disconnect = sourceOf("async function disconnectGitHubInstallation");
    expect(disconnect).toContain("runCurrentWorkspaceOperation({");
    expect(disconnect.indexOf("ownsWorkspaceOperation(")).toBeLessThan(
      disconnect.indexOf("await refreshGitHub("),
    );
  });

  test("workspace refreshes used by Slack cannot upsert after their route transition", () => {
    const refreshWorkspace = sourceOf("const refreshWorkspace = useCallback");
    expect(refreshWorkspace).toContain("captureWorkspaceInvocation(workspaceId)");
    expect(refreshWorkspace.indexOf("ownsWorkspaceInvocation(")).toBeLessThan(
      refreshWorkspace.indexOf("changeWorkspaces("),
    );
  });

  test("ambiguous managed sign-out reconciles the cookie before access reload", () => {
    const signOut = sourceOf("async function handleManagedSignOut()");
    expect(signOut).not.toContain("previousAuthSession");
    expect(signOut).toContain("signOutWithAuthoritativeReconciliation<AuthSession>");
    expect(signOut).toContain("readSession: fetchAuthSession");
    expect(signOut.indexOf("setAuthSession(result.session)")).toBeLessThan(
      signOut.indexOf("setAccessKeyVersion((version) => version + 1)"),
    );
  });
});
