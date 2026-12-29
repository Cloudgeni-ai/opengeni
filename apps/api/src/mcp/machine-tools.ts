import * as z4 from "zod/v4";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { codemodeWorkspaceUrl } from "@opengeni/config";
import { type AccessGrant, isSecretReferenceError, setupCardReader } from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  CONNECTED_MACHINE_CAPABILITY_ID,
  type FleetContext,
  type FleetServices,
  MissingPermissionRefusal,
  type RunOnOp,
  browserExtension,
  connectedMachineCommandBaseUrl,
  createRunOnSecretResolver,
  createSessionCredentialEnvironment,
  fleetAgentNotice,
  listFleet,
  nativeConnectionCapabilityRecommendations,
  provisionSandbox,
  requireLiveAgentAttemptAuthorization,
  runOnSandbox,
  runOnToolResult,
  swapActiveSandbox,
  userSetupCardPayload,
} from "@opengeni/core";
import { personalGitExecEnvironmentForAttempt } from "@opengeni/core/git-credentials";
import {
  appendTurnCapabilityCardOnce,
  authorizePersonalMachineForAttempt,
  getSandbox,
  getSessionTurnSurfaces,
  getEnrollment,
  listEnrollments,
  removeEnrollment,
  requireSession,
} from "@opengeni/db";
import { publishDurableSessionEvents } from "@opengeni/events";
import { mergeGitConfigEnvironment, mintSandboxCodemodeToken } from "@opengeni/runtime/sandbox";
import { randomUUID } from "node:crypto";
import { vaultProviderRegistryFor } from "../routes/vault-providers";
import {
  exactAgentAttemptClaims,
  sessionFleetContextForCaller,
} from "../sandbox/agent-fleet-context";
import { mintEnrollToken } from "../sandbox/enrollment";
import { enableMachineScreenControl, enrollmentAccess } from "../sandbox/screen-control";
import { ensureSessionGroupReady as ensureViewerSessionGroupReady } from "../sandbox/viewer";
import { appendCapabilityCardEvent, capabilitySetupProjection } from "./capability-setup";
import {
  browserExtensionForAgents,
  browserExtensionSentence,
  connectedMachineCardReadyMessage,
  personConnectedMachines,
} from "./connected-machine-card";
import {
  ToolArgumentError,
  ToolRefusal,
  isSecretReferenceRefusal,
  markToolRefusal,
} from "./tool-refusal";
import {
  type JsonResult,
  UUID_TARGET,
  authorizeFirstPartySession,
  exactAgentCommandContext,
} from "./tool-support";
import { type UserSetupCardPost, sessionChatUrl, withUserSetupCard } from "./user-setup-card";

const sandboxAttachInput = { target: z4.string().min(1) };

const sandboxSwapInput = { target: z4.string().min(1) };

const runOnInput = {
  target: z4.string().min(1),
  op: z4.discriminatedUnion("kind", [
    z4.object({
      kind: z4.literal("exec"),
      cmd: z4.string().min(1),
      workdir: z4.string().optional(),
    }),
    z4.object({ kind: z4.literal("read"), path: z4.string().min(1) }),
    z4.object({
      kind: z4.literal("write"),
      path: z4.string().min(1),
      content: z4.string(),
    }),
  ]),
};

const sandboxProvisionInput = {
  kind: z4.enum(["selfhosted", "modal"]),
  name: z4.string().min(1).max(120).optional(),
};

export function registerFleetTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string,
  json: JsonResult,
): void {
  const services: FleetServices = {
    db: deps.db,
    settings: deps.settings,
    bus: deps.bus,
    ensureSessionGroupReady: async (ctx) => {
      const session = await requireSession(deps.db, ctx.workspaceId, ctx.sessionId);
      return await ensureViewerSessionGroupReady(
        { db: deps.db, settings: deps.settings, bus: deps.bus },
        {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          session,
          subjectId: ctx.subjectId ?? null,
        },
      );
    },
  };

  // Resolve the session's group sandbox (the default/home fleet member) at
  // call-time via the shared helper (same context the user-authenticated swap
  // REST route builds). Throws when the session has no box (backend:none) — the
  // fleet is only meaningful for a session that runs in a sandbox.
  const fleetContext = async (): Promise<FleetContext> => {
    return await sessionFleetContextForCaller(deps, grant, sessionId);
  };

  const oneOffCodemodeEnvironment = async (
    op: RunOnOp,
    target: string,
  ): Promise<Readonly<Record<string, string>> | undefined> => {
    if (op.kind !== "exec") return undefined;
    const claims = exactAgentAttemptClaims(grant);
    if (!claims || claims.sessionId !== sessionId) return undefined;
    // The token names the machine the exec runs on, so a Codemode tool that
    // takes a workspace path (sandbox_file_publish) resolves it there rather
    // than on the session's active sandbox. run_on targets are sandbox ids.
    const material = await mintSandboxCodemodeToken(
      deps.settings,
      { accountId: grant.accountId, workspaceId: grant.workspaceId },
      {
        ...claims,
        ...(UUID_TARGET.test(target) ? { executionSandboxId: target.toLowerCase() } : {}),
      },
    );
    if (!material) return undefined;
    return {
      OPENGENI_CODEMODE_URL: codemodeWorkspaceUrl(deps.settings, grant.workspaceId),
      OPENGENI_CODEMODE_TOKEN: material.token,
      ...(deps.settings.ogtoolPackageSpec
        ? { OPENGENI_OGTOOL_PACKAGE_SPEC: deps.settings.ogtoolPackageSpec }
        : {}),
    };
  };

  // An exact agent attempt's run_on exec also carries the same Your GitHub
  // environment an agent-turn command gets on a Connected Machine: Git (and gh,
  // on agents that support it) act as the person for that attempt's accepted
  // repositories. Without them, the command runs as before. If the chat's
  // repositories can't be read, the command does not run, so it never falls
  // back to the machine's own GitHub login. It is prepared only once the
  // target resolved to a machine.
  const oneOffExecEnvironment = async (
    op: RunOnOp,
    target: string,
  ): Promise<Readonly<Record<string, string>> | undefined> => {
    const codemode = await oneOffCodemodeEnvironment(op, target);
    const claims = op.kind === "exec" ? exactAgentAttemptClaims(grant) : null;
    if (!claims || claims.sessionId !== sessionId) return codemode;
    const personal = await personalGitExecEnvironmentForAttempt({
      db: deps.db,
      settings: deps.settings,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      sessionId,
      attemptId: claims.attemptId,
    }).catch(() => {
      throw new ToolRefusal("Your GitHub could not be prepared for this command. Try again.");
    });
    return personal ? mergeGitConfigEnvironment(codemode ?? {}, personal) : codemode;
  };

  // A refusal the person can fix themselves (USER_SETUP_BLOCKERS, for example
  // the owner not having allowed this chat to use their machine yet) posts the
  // setup card right away, in the agent's own turn, so the person sees the fix
  // without the agent having to find and call the card tool. Only exact agent
  // attempts post it. A machine card names the machine the agent asked for, so
  // it can lead with allowing that machine. A repeated refusal for the same
  // machine in the same turn reuses that turn's card; the lookup and append run
  // atomically under the attempt fence so parallel refusals cannot stack
  // copies. Cards for every other capability are never limited.
  const userSetupCard =
    (toolName: string, target: string): UserSetupCardPost =>
    async (blocker) => {
      const requestedSandboxId = UUID_TARGET.test(target) ? target.toLowerCase() : null;
      if (!exactAgentAttemptClaims(grant)) return null;
      const claims = exactAgentCommandContext(grant, sessionId);
      const payload = userSetupCardPayload(blocker, { toolName, requestedSandboxId });
      if (!payload) return null;
      const appended = await appendTurnCapabilityCardOnce(
        deps.db,
        grant.workspaceId,
        sessionId,
        claims.callerTurnId,
        claims.callerExecutionGeneration,
        claims.callerAttemptId,
        blocker.capabilityId,
        { type: "tool.auth_needed", payload },
        requestedSandboxId,
      );
      await publishDurableSessionEvents(deps.bus, grant.workspaceId, sessionId, appended.events);
      if (!appended.accepted) {
        throw new ToolRefusal("The calling turn was replaced before the setup card committed.");
      }
      // Someone reading this chat where the card shows (for example inside a
      // host app, also for a scheduled run there) needs no link, and may not
      // be able to open one.
      const surfaces = await getSessionTurnSurfaces(
        deps.db,
        grant.workspaceId,
        claims.callerTurnId,
      ).catch(() => null);
      const reader = setupCardReader(surfaces?.surface, surfaces?.personSurface);
      return {
        eventId: appended.existingEventId ?? appended.events[0]?.id ?? null,
        reader,
        chatUrl:
          reader === "here"
            ? null
            : sessionChatUrl(
                deps.settings.webBaseUrl ?? deps.settings.publicBaseUrl,
                grant.workspaceId,
                sessionId,
              ),
      };
    };

  server.registerTool(
    "sandboxes_list",
    {
      description:
        "List the sandboxes this session can run on: the person's connected computers and machines (enrolled selfhosted Connected Machines, such as their Mac, Windows PC or laptop, Linux desktop or server), plus the session's own managed sandbox when the deployment has one. Check it before telling the person you cannot reach their computer; when exactly one entry fits what they mean, use it without asking which. To work on a machine (commands, files, its screen with computer_open, a browser on it with browser_open), sandbox_swap to its `id`; staying there afterwards is fine. run_on is a one-off side channel to another machine without swapping. When talking to the person, name their computers plainly; never mention sandboxes, placements, swaps, sessions, enrollments, tool names or ids. `operationAvailability` is authoritative for ordinary shell/files use: `wakeable` means the next ordinary operation will wake or restore the idle managed home sandbox, even when `liveness=offline`, `leaseLiveness=cold|draining`, or `attachable=false`. `attachable` describes an already-live swap target, not ordinary operation availability. `recovering` requires a bounded retry/typed recovery result; `unavailable` is not usable. Provider, lease, route, archive, restore, workspace, lease epoch, and route epoch remain separate truth dimensions. Use an entry `id` as an attach/swap/run_on target.",
      inputSchema: {},
    },
    async () => {
      const fleet = await listFleet(services, await fleetContext());
      // The notice comes first so it is read before the machine details.
      return json({ notice: fleetAgentNotice(fleet), ...fleet });
    },
  );

  server.registerTool(
    "sandbox_attach",
    {
      description:
        'Attach this session to a sandbox for subsequent sandbox operations. The target must be owned and verified ready. A managed-home session currently running on a Connected Machine crosses a safe attempt boundary when attached back to home: the platform checkpoints completed work and continues the same logical turn on home without another user message. A same-target attach is a repair request: it revalidates readiness and advances the route epoch rather than returning unchanged success. Recovery-in-progress/degraded/unrecoverable outcomes are typed. Use a sandboxes_list `id`, or "session"/"default" for the session\'s own managed sandbox when the deployment has one.',
      inputSchema: sandboxAttachInput,
    },
    async ({ target }) =>
      json(
        await withUserSetupCard(
          await swapActiveSandbox(services, await fleetContext(), target),
          userSetupCard("sandbox_attach", target),
        ),
      ),
  );

  server.registerTool(
    "sandbox_swap",
    {
      description:
        'Swap the active sandbox for this session mid-conversation: commands, files, computer_open and browser_open then work on that machine. Staying on it is a fine end state; there is no need to swap back. Validates ownership and verified readiness, then advances the route epoch. A managed-home session currently running on a Connected Machine crosses a safe attempt boundary when swapped back to home: the platform checkpoints completed work and continues the same logical turn on home without another user message. Same-target swaps also revalidate and fence stale route caches. An operation that encountered provider disappearance is not replayed; retry only after a typed recovery-ready result. Use a sandboxes_list `id`, or "session"/"default" for the session\'s own managed sandbox when the deployment has one.',
      inputSchema: sandboxSwapInput,
    },
    async ({ target }) =>
      json(
        await withUserSetupCard(
          await swapActiveSandbox(services, await fleetContext(), target),
          userSetupCard("sandbox_swap", target),
        ),
      ),
  );

  server.registerTool(
    "run_on",
    {
      description:
        "Run a ONE-OFF op on a SPECIFIC enrolled selfhosted machine WITHOUT changing this session's active sandbox (a side-channel to another machine). Ops: exec (run a command), read (read a file), write (write a file). Exec returns exact exitCode plus typed timedOut and the effective deadlineMs. Long-running agent calls return state:running and a retained commandId: use command_read or command_wait rather than starting the command again. The observation wait does not stop the process. A deadline kill or a result without terminal proof or retained command ownership is never ok:true, and an ambiguous transport loss is not replayed. `target` = a selfhosted sandboxes_list `id`. To make a machine the active sandbox instead, use sandbox_swap.",
      inputSchema: runOnInput,
    },
    async ({ target, op }) => {
      try {
        const typedOp = op as RunOnOp;
        // W1 (DL-9): an exact agent attempt resolves `{{secret:…}}` references.
        const claims = exactAgentAttemptClaims(grant);
        const secretResolver =
          claims && claims.sessionId === sessionId && typedOp.kind !== "read"
            ? await createRunOnSecretResolver(
                deps,
                { accountId: grant.accountId, workspaceId: grant.workspaceId, ...claims },
                (subjectId) =>
                  vaultProviderRegistryFor(deps, { workspaceId: grant.workspaceId, subjectId }),
              )
            : null;
        return runOnToolResult(
          await withUserSetupCard(
            await runOnSandbox(services, await fleetContext(), target, typedOp, {
              transientExecEnvironment: () => oneOffExecEnvironment(typedOp, target),
              ...(secretResolver ? { secretResolver } : {}),
              // The session's credential profile reaches run_on commands too.
              ...(secretResolver && claims && typedOp.kind === "exec"
                ? {
                    credentials: createSessionCredentialEnvironment({
                      db: deps.db,
                      workspaceId: grant.workspaceId,
                      sessionId: claims.sessionId,
                      resolver: secretResolver,
                    }),
                  }
                : {}),
            }),
            userSetupCard("run_on", target),
          ),
          json,
        );
      } catch (error) {
        if (isSecretReferenceError(error)) {
          const result = {
            isError: true,
            content: [{ type: "text" as const, text: error.toModelOutput() }],
          };
          return isSecretReferenceRefusal(error) ? markToolRefusal(result) : result;
        }
        throw error;
      }
    },
  );

  server.registerTool(
    "sandbox_provision",
    {
      description:
        "Provision a new sandbox for the fleet. kind=selfhosted posts the Connected Machine card in this chat: the person sets up their own computer from the card and chooses it for this chat; once it is connected, the card also offers the Chrome browser extension. When you can already run commands on the target machine, install it yourself with connected_machine_enroll_token instead. kind=modal creates a named Modal sandbox record, but it is NOT yet attachable as a swap target: routing a session onto a second Modal box is not supported yet, so sandbox_swap to its id is rejected. Use the session's own box (the default) or attach a Connected Machine instead.",
      inputSchema: sandboxProvisionInput,
    },
    async ({ kind, name }) => {
      if (kind === "selfhosted" && exactAgentAttemptClaims(grant)) {
        // Same live-attempt authority the other fleet tools resolve, without
        // requiring a session box: a chat with no sandbox can still connect one.
        await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId);
        const item = nativeConnectionCapabilityRecommendations({
          connectedMachines: true,
          browserExtension: browserExtension(deps.settings),
        }).find((candidate) => candidate.id === CONNECTED_MACHINE_CAPABILITY_ID)!;
        const setup = await capabilitySetupProjection(
          deps,
          grant.workspaceId,
          item,
          new Set(),
          new Set(),
          false,
          new Set(),
          // A workspace admin tool, like sandboxes_list that its result names.
          new Set(["sandboxes_list"]),
        );
        if (setup.status === "unavailable") {
          return json({ kind: "selfhosted", status: "unavailable", message: setup.detail });
        }
        const { eventId } = await appendCapabilityCardEvent(deps, grant, sessionId, {
          item,
          action: "connect",
          rationale: "Connect your computer so this chat can run on it.",
          toolName: "sandbox_provision",
        });
        return json({
          kind: "selfhosted",
          status: "card_posted",
          eventId,
          message:
            setup.status === "ready"
              ? `${connectedMachineCardReadyMessage(
                  await personConnectedMachines(deps, grant, sessionId),
                  browserExtensionForAgents(deps.settings),
                )} Check sandboxes_list after they confirm.`
              : `The Connected Machine card was posted. It shows the person what to do, so do not describe its buttons or steps; nothing is connected yet. Check sandboxes_list after they confirm. ${browserExtensionSentence(browserExtensionForAgents(deps.settings))}`,
        });
      }
      return json(
        await provisionSandbox(services, await fleetContext(), {
          kind,
          ...(name ? { name } : {}),
        }),
      );
    },
  );
}

const connectedMachineEnrollTokenInput = { allowScreenControl: z4.boolean().optional() };

const connectedMachineEnableScreenControlInput = { target: z4.string().min(1) };

const connectedMachineRemoveInput = {
  enrollmentId: z4.string().uuid(),
  expectedUpdatedAt: z4.string().datetime({ offset: true }).optional(),
  idempotencyKey: z4.string().trim().min(1).max(200).optional(),
};

// Enrollment-management surface for creating tokens and removing machines. This is
// deliberately separate from the session-scoped fleet tools: a worker can list,
// attach, or run on a machine only with session authority, while removal requires
// the explicit enrollments:manage permission. Removal accepts enrollment ids,
// never sandbox ids; a Modal record cannot be removed through this operation.
export function registerConnectedMachineTools(
  server: McpServer,
  deps: ApiRouteDeps,
  grant: AccessGrant,
  sessionId: string | null,
  json: JsonResult,
): void {
  server.registerTool(
    "connected_machine_enroll_token",
    {
      description:
        "Create a single-use Connected Machine enrollment token for this workspace (expires in one hour) using existing enrollments:manage authority. Returns the token, expiry and Unix/PowerShell install commands. Use it when you can run commands on the target machine yourself (run_on, SSH, a VM you control): run the matching command there, then verify the machine with sandboxes_list. One token connects one machine; mint another for each additional machine (the same machine may rerun its command). When the person must run it on their own computer, post the Connected Machine card instead (capability_authorization_request with api:connected-machine), which mints the command in their browser; do not paste a token into the chat. Screen control is optional and defaults off; to turn it on for a machine that is already connected, use connected_machine_enable_screen_control instead of reconnecting. The token grants whole-machine access on enrollment; do not put it in public code or unrelated logs. Existing machine connections are preserved. For Chrome, the person installs the " +
        browserExtension(deps.settings).name +
        " extension (" +
        browserExtension(deps.settings).installUrl +
        ") after the machine is connected.",
      inputSchema: connectedMachineEnrollTokenInput,
    },
    async ({ allowScreenControl }) => {
      if (sessionId) {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      }

      // Before a token is minted: without an address there is no command to
      // return it in, and a token nobody received would only wait to expire.
      const base = connectedMachineCommandBaseUrl(deps.settings);
      const minted = await mintEnrollToken(deps, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        allowScreenControl: allowScreenControl ?? false,
      });
      if (!minted) throw new Error("enrollment credential plane is not configured");
      const unixQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const windowsQuote = (value: string) => `'${value.replaceAll("'", "''")}'`;
      return json({
        ...minted,
        workspaceId: grant.workspaceId,
        allowScreenControl: allowScreenControl ?? false,
        installCommandUnix: `curl -fsSL ${unixQuote(`${base}/install.sh`)} | OPENGENI_API_URL=${unixQuote(base)} OPENGENI_ENROLL_TOKEN=${unixQuote(minted.token)} sh`,
        installCommandWindows: `$env:OPENGENI_API_URL=${windowsQuote(base)}; $env:OPENGENI_ENROLL_TOKEN=${windowsQuote(minted.token)}; irm ${windowsQuote(`${base}/install.ps1`)} | iex`,
      });
    },
  );
  server.registerTool(
    "connected_machine_enable_screen_control",
    {
      description:
        "Turn screen control on for a machine that is already connected, in place, so agents can see and use its screen (computer and attached-Chrome tools). `target` is a sandboxes_list id or an enrollment id. Needs no human click, token, terminal or reconnect: the platform records the consent on that machine and its agent refreshes its own credentials over the live connection. status=active means it is on now. status=pending means it is allowed and turns on by itself: reason=offline when the machine next connects; reason=agent_update_required after its agent is updated (update it with the machine update action, POST /v1/workspaces/{workspaceId}/machines/{enrollmentId}/update); reason=renewal_failed: call again shortly; reason=reconnect_required: the machine's connection predates in-place changes, so rerun the connect command on it (connected_machine_enroll_token with allowScreenControl=true). On a Mac the OS must also allow Screen Recording, Accessibility and Input Monitoring for the app that runs the agent (the name macOS lists in those panes): open each pane on the Mac with run_on exec `open 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'` (Privacy_Accessibility, Privacy_ListenEvent; also the privacy-settings machine action) and ask the person to switch that app on there, choosing Quit & Reopen if macOS asks; the machine list reports runtime.macPermissions. Chrome additionally needs the " +
        browserExtension(deps.settings).name +
        " extension (" +
        browserExtension(deps.settings).installUrl +
        ") on that machine.",
      inputSchema: connectedMachineEnableScreenControlInput,
    },
    async ({ target }) => {
      if (sessionId) {
        await authorizeFirstPartySession(deps, grant, sessionId, "session.first_party_mcp.call");
      }

      // Personal machines belong to the person the attempt acts for.
      const attempt = sessionId ? exactAgentAttemptClaims(grant) : null;
      const resourceGrant =
        sessionId && attempt
          ? {
              ...grant,
              subjectId:
                (await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId))
                  .initiatingHumanSubjectId ?? grant.subjectId,
            }
          : grant;
      const enrollments = await listEnrollments(deps.db, resourceGrant, { status: "active" });
      let enrollment = enrollments.find((candidate) => candidate.id === target);
      if (!enrollment) {
        const sandbox = await getSandbox(deps.db, resourceGrant, target).catch(() => null);
        enrollment = enrollments.find((candidate) => candidate.id === sandbox?.enrollmentId);
      }
      if (!enrollment) {
        throw new ToolArgumentError(
          "machine not found in this access scope; use a sandboxes_list id",
        );
      }
      if (enrollment.scope === "organization" && !grant.permissions.includes("account:admin")) {
        throw new MissingPermissionRefusal("account:admin");
      }
      if (enrollment.scope === "user" && sessionId && attempt) {
        // The same per-attempt admission run_on requires for personal machines.
        const admitted = await authorizePersonalMachineForAttempt(deps.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: resourceGrant.subjectId,
          sessionId,
          turnId: attempt.turnId,
          attemptId: attempt.attemptId,
          executionGeneration: attempt.executionGeneration,
          enrollmentId: enrollment.id,
          requireActiveSandbox: false,
        }).catch(() => false);
        if (!admitted) {
          throw new Error("personal Connected Machine authority was not admitted for this attempt");
        }
      }
      const result = await enableMachineScreenControl(
        {
          db: deps.db,
          settings: deps.settings,
          ...(deps.bus ? { bus: deps.bus } : {}),
          observability: deps.observability,
        },
        {
          enrollment,
          access: enrollmentAccess(enrollment, resourceGrant),
          actor: {
            subjectId: grant.subjectId,
            sessionId: sessionId ?? null,
            attemptId: attempt?.attemptId ?? null,
          },
        },
      );
      return json({ ...result, machine: enrollment.id });
    },
  );
  server.registerTool(
    "connected_machine_remove",
    {
      description:
        "Remove one enrolled self-hosted machine while it is offline. Access is revoked, future heartbeat/reconnect credentials are rejected, and session, route, lease, archive, and audit history is retained. Sessions that point at the machine are detached atomically, including ones whose turn is queued, paused or recovering (their next attempt uses no machine); machine-home sessions become compute-less (backend none) until another sandbox is selected. Only a live machine lease or pending lease recovery blocks removal, with a typed outcome that explains what must settle before retrying. Pass the enrollmentId from the Machines surface, never a Modal sandbox id. Reconnecting later requires fresh enrollment through device approval or an authorized enrollment token.",
      inputSchema: connectedMachineRemoveInput,
    },
    async ({ enrollmentId, expectedUpdatedAt, idempotencyKey }) => {
      const resourceGrant =
        sessionId && exactAgentAttemptClaims(grant)
          ? {
              ...grant,
              subjectId:
                (await requireLiveAgentAttemptAuthorization(deps.db, grant, sessionId))
                  .initiatingHumanSubjectId ?? grant.subjectId,
            }
          : grant;
      const enrollment = await getEnrollment(deps.db, resourceGrant, enrollmentId);
      if (!enrollment) {
        throw new ToolArgumentError("machine enrollment not found in this access scope");
      }
      if (enrollment.scope === "organization" && !grant.permissions.includes("account:admin")) {
        throw new MissingPermissionRefusal("account:admin");
      }
      const result = await removeEnrollment(deps.db, {
        accountId: grant.accountId,
        workspaceId: enrollment.workspaceId,
        callerWorkspaceId: grant.workspaceId,
        enrollmentId,
        operationKey: idempotencyKey?.trim() || randomUUID(),
        ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
        subjectId: resourceGrant.subjectId,
      });
      if (!result) {
        throw new ToolArgumentError("machine enrollment not found in this workspace");
      }
      return json({ revoked: result.removed, ...result });
    },
  );
}
