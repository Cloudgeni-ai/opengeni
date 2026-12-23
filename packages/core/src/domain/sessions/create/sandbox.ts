import { type Settings, currentSandboxBackendFor, sandboxSizeOffered } from "@opengeni/config";
import type { AccessGrant, CreateSessionRequest, Session } from "@opengeni/contracts";
import {
  type Database,
  getAnySessionInGroup,
  getEnrollment,
  getSandbox,
  listDistinctRigVersionIdsInGroup,
} from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { managedSessionGroupBackend } from "../../../sandbox/runtime-settings";
import { type PreparedOrgAgentSessionCreate, refuseOrgAgentChatMachine } from "../../org-agents";
import { organizationPlanAllowsLargeSandbox } from "../usage";

/** Where a new chat runs: the box it joins or its own one, that box's backend, OS and size, and the machine it starts on. */
export async function resolveSessionSandbox({
  grant,
  workspaceId,
  orgAgent,
  payload,
  db,
  parentSessionId,
  parentSession,
  settings,
  personalResourceSubjectId,
  frozenRigVersionId,
}: {
  grant: AccessGrant;
  workspaceId: string;
  orgAgent: PreparedOrgAgentSessionCreate | null;
  payload: CreateSessionRequest;
  db: Database;
  parentSessionId: string | null;
  parentSession: Session | null;
  settings: Settings;
  personalResourceSubjectId: string | null;
  frozenRigVersionId: string | null;
}) {
  // Parent linkage: a worker is linked to its manager ONLY from the
  // worker-signed sessionId claim on the creating grant — the manager
  // session's own id, signed into the delegated token by the worker and never
  // agent- or caller-controlled. A grant without that claim (a workspace API
  // key, any non-delegated grant) creates a parentless top-level session.
  //
  // We deliberately do NOT honor a caller-supplied parentSessionId: it would
  // let any sessions:create grant aim a worker at an arbitrary session's id so
  // its completion wake injects a user.message + queued turn into that session
  // without holding sessions:control on it (a cross-session write escalation).
  // The claim is the only trustworthy parent source.
  // Shared-sandbox placement (addendum 05 §D.2/§D.3, decision I10/OD-S1).
  //
  // The DEFAULT rule is context-dependent and resolved server-side from the
  // TRUSTED claim, never caller-supplied: when `sandbox` is omitted, a session
  // spawned FROM INSIDE a session (parentSessionId present ⇒ a worker-signed
  // sessionId claim) defaults to "shared" (join the creator's box); a top-level
  // create (no parent) defaults to "new" (a private singleton box). Explicit
  // values always win — except a named `targetSandboxId` is a different compute
  // home, not a share of the creator's box. Omission plus a machine target
  // therefore defaults to "new" so the honest-label selfhosted home can fire
  // (a backend:"none" parent has no box to share; inheriting "none" then 422s
  // at seed). Explicit shared/{groupId} plus a machine target is contradictory
  // and 422s rather than silently dropping the target.
  //
  // null sandboxGroupId ⇒ createSession seeds the new row's own id (singleton,
  // today's 1:1 behavior). A shared/{groupId} spawn inherits the box's backend
  // (it is literally the same box; the child cannot pick its own). Cross-
  // workspace sharing is forbidden by construction: getSession/
  // getAnySessionInGroup are RLS-workspace-scoped, so a foreign parent/group
  // returns null → 404; the group uuid is NOT an access boundary, the workspace
  // filter is (stress (e)).
  if (payload.targetSandboxId && payload.sandbox !== undefined && payload.sandbox !== "new") {
    throw new HTTPException(422, {
      message:
        "targetSandboxId requires an own sandbox (omit sandbox or pass 'new'); it cannot join a shared group",
    });
  }
  const sandboxChoice =
    payload.sandbox ?? (payload.targetSandboxId ? "new" : parentSessionId ? "shared" : "new");
  let sandboxGroupId: string | null = null;
  let inheritedBackend: Session["sandboxBackend"] | undefined;
  let inheritedSandboxOs: Session["sandboxOs"] | undefined;
  // The size of the box a shared spawn joins. A box keeps the size it was
  // created with, so every session of a group carries the group's size.
  let inheritedSandboxSize: NonNullable<Session["sandboxSize"]> | undefined;
  // A Free or unpaid organization's box is never large, so its sessions are
  // created standard and never split a box over size. Read only when a large
  // size is asked for where the deployment offers it.
  const planAllowsLarge =
    payload.sandboxSize === "large" && sandboxSizeOffered(settings, "compute", "large")
      ? await organizationPlanAllowsLargeSandbox(db, settings, {
          accountId: grant.accountId,
          workspaceId,
        })
      : false;
  // Whether this deployment can give this session on `backend` the large size.
  const largeSizeOffered = (backend: Session["sandboxBackend"]): boolean => {
    const managed = managedSessionGroupBackend(settings.sandboxBackend, backend);
    return managed !== null && sandboxSizeOffered(settings, managed, "large") && planAllowsLarge;
  };
  let inheritedActiveTarget: {
    sandboxId: string;
    workingDir: string | null;
  } | null = null;
  // Variable Sets no longer split boxes (W1 secrets delivery): user secrets are
  // resolved per command from `{{secret:…}}` references and never ride the box
  // manifest, so sessions with different selections share a box safely.
  // RIG-AWARE GROUPING (M3): the
  // box's rig-baked setup/tooling is fixed at cold-create, so a session joining a
  // shared box must ride the SAME frozen rig_version_id. A mismatch is a genuine
  // shared-state conflict (the box was set up for a different rig) — the INHERITED
  // default falls back to an own box, an EXPLICIT shared/{groupId} request 422s at
  // create rather than poisoning the first turn on the lease's rig-conflict guard.
  // null on either side = compatible (a rig-less session shares with a rig-less
  // box exactly as today); the boxless backend:'none' exemption is shared with the
  // env gate (no box state to conflict).
  const rigVersionMatchesGroup = (memberRigVersionId: string | null): boolean =>
    memberRigVersionId === frozenRigVersionId;
  if (sandboxChoice === "shared") {
    if (!parentSessionId) {
      throw new HTTPException(422, {
        message:
          "sandbox:'shared' requires a parent session (spawn from inside a session); use 'new' for a top-level create.",
      });
    }
    if (!parentSession) {
      throw new Error("trusted parent session was not resolved");
    }
    const parent = parentSession;
    const parentBoxed = parent.sandboxBackend !== "none";
    const parentSize = parent.sandboxSize ?? "standard";
    // An omitted `sandbox` with a size the creator's box does not have, which
    // an own box could have, means an own box at that size. A child naming
    // `sandbox` explicitly joins and keeps the box's size.
    const sizeSplit =
      payload.sandbox === undefined &&
      parentBoxed &&
      payload.sandboxSize !== undefined &&
      payload.sandboxSize !== parentSize &&
      (payload.sandboxSize === "standard" ||
        largeSizeOffered(payload.sandboxBackend ?? settings.sandboxBackend));
    let rigMismatch = parentBoxed && !rigVersionMatchesGroup(parent.rigVersionId ?? null);
    if (parentBoxed && !rigMismatch) {
      const memberRigVersionIds = await listDistinctRigVersionIdsInGroup(
        db,
        workspaceId,
        parent.sandboxGroupId,
      );
      rigMismatch = !memberRigVersionIds.every((memberRigVersionId) =>
        rigVersionMatchesGroup(memberRigVersionId),
      );
    }
    if (rigMismatch) {
      if (payload.sandbox === "shared") {
        // The caller explicitly asked to share while carrying a different rig —
        // surface the conflict at create time, not turn time.
        throw new HTTPException(422, {
          message:
            "sandbox:'shared' requires the same sandbox environment as the creator's box (setup is fixed at creation); omit sandbox or pass 'new' when selecting a different sandbox environment.",
        });
      }
      // Inherited default: deterministic separation on the genuine shared-state
      // conflict — the worker gets its own box (resolved like a top-level
      // create: payload.sandboxBackend, else the deployment default) and its
      // turn runs.
    } else if (!sizeSplit) {
      sandboxGroupId = parent.sandboxGroupId;
      inheritedBackend = parent.sandboxBackend;
      inheritedSandboxOs = parent.sandboxOs;
      inheritedSandboxSize = parentSize;
      // A Connected Machine route is session-local even when two sessions share
      // one logical sandbox group. Copy the trusted parent's exact active route
      // so an omitted child sandbox really does share the creator's current box
      // instead of creating a selfhosted row with no bound agent.
      inheritedActiveTarget = parent.activeSandboxId
        ? {
            sandboxId: parent.activeSandboxId,
            workingDir: parent.workingDir,
          }
        : null;
    }
  } else if (typeof sandboxChoice === "object") {
    const member = await getAnySessionInGroup(
      db,
      workspaceId,
      sandboxChoice.groupId,
      // An agent reaches private Slack chats only in its own tree.
      parentSession
        ? { subjectId: null, rootSessionId: parentSession.rootSessionId }
        : { subjectId: grant.subjectId },
    );
    if (!member) {
      throw new HTTPException(404, {
        message: `sandbox group not found in workspace: ${sandboxChoice.groupId}`,
      });
    }
    if (member.sandboxBackend !== "none") {
      // Deterministic all-members check for the frozen rig version (M3): the
      // box's rig setup is fixed at creation, so every member must ride the rig
      // this create resolved (or the group is rig-less and so is this create).
      const memberRigVersionIds = await listDistinctRigVersionIdsInGroup(
        db,
        workspaceId,
        sandboxChoice.groupId,
      );
      if (
        !memberRigVersionIds.every((memberRigVersionId) =>
          rigVersionMatchesGroup(memberRigVersionId),
        )
      ) {
        throw new HTTPException(422, {
          message: `sandbox group ${sandboxChoice.groupId} uses a different sandbox environment (setup is fixed at creation); select the group's sandbox environment or omit sandbox for a separate box.`,
        });
      }
    }
    sandboxGroupId = sandboxChoice.groupId;
    inheritedBackend = member.sandboxBackend;
    inheritedSandboxOs = member.sandboxOs;
    inheritedSandboxSize = member.sandboxSize ?? "standard";
    // Naming the creator's own group is the explicit spelling of "shared".
    // The machine route is session-local, so copy the trusted parent's exact
    // route as the omitted default does; otherwise the child lands on the
    // group's managed box, a different filesystem from the creator's machine.
    if (parentSession && parentSession.sandboxGroupId === sandboxChoice.groupId) {
      inheritedActiveTarget = parentSession.activeSandboxId
        ? {
            sandboxId: parentSession.activeSandboxId,
            workingDir: parentSession.workingDir,
          }
        : null;
    }
  }
  // else "new": leave sandboxGroupId null → own singleton group (group ≡ id).
  // A working dir is only meaningful for a TARGETED machine (it is the chosen
  // box's path/cwd base). Present without a targetSandboxId is a malformed request
  // — reject it at the edge (mirrors the backend:'none' guard) rather than silently
  // dropping it, since the default group box has no working-dir seam yet.
  if (payload.workingDir !== undefined && !payload.targetSandboxId) {
    throw new HTTPException(422, {
      message:
        "workingDir requires targetSandboxId (it is the targeted machine's working directory)",
    });
  }
  // A registry-built selfhosted client is deliberately inert: it has no live
  // agent identity until a concrete Connected Machine is named. Reject an own
  // targetless home before persisting a session whose first turn can only fail.
  // Shared children retain their already-bound group through inheritedBackend.
  if (
    inheritedBackend === undefined &&
    !payload.targetSandboxId &&
    (payload.sandboxBackend ?? settings.sandboxBackend) === "selfhosted"
  ) {
    throw new HTTPException(422, {
      message: "selfhosted sessions require targetSandboxId; select an online Connected Machine",
    });
  }
  // Honest-label (Stage-D closure): a session TARGETED at a Connected
  // Machine (a selfhosted sandbox) runs machine-primary every turn, so its HOME
  // sandbox_backend must read "selfhosted" — not the deployment cloud default —
  // so the session row + first turn honestly reflect where the agent runs (the
  // Machines dashboard, the turn's warm-metering, and the file-download plane all
  // key off this). GUARDS: (1) only when not inheriting a shared box
  // (inheritedBackend undefined). Named targetSandboxId already 422s
  // shared/{groupId} and defaults omission to own-box above, so this check is a
  // backstop if those placement rules change; a shared spawn without a target
  // is still literally the creator's box and must NOT be relabeled; (2) only
  // when the target's kind is actually "selfhosted" — targetSandboxId also
  // accepts a first-class MODAL sandbox id (resolveTarget), which must never be
  // mislabeled. A not-found / non-selfhosted / modal target falls through to the
  // default; the seed swap in createAndStartSession still validates
  // ownership/liveness and 422s a bad target. (3) only when the feature flags
  // that make the worker actually take the machine-primary path are ON
  // (sandboxOwnershipEnabled + sandboxSelfhostedEnabled/routing) — otherwise the
  // worker ignores the active pointer and a home="selfhosted" turn would fall to
  // the registry client with no bound agentId and throw; with the flags off we
  // keep the cloud default and the machine layers as a (pre-honest-label) overlay.
  // sandbox_os (the OS axis the worker's group-box resume + the OS-labeling
  // surfaces key off) must ALSO reflect the targeted machine, not the "linux"
  // schema default — a session run on a macOS Connected Machine that labels
  // itself linux lies to those surfaces. Derived under the SAME guards as the
  // backend relabel; the enrollment (joined via the sandbox's enrollmentId)
  // carries the OS. enrollmentOsValues and the sessions.sandbox_os value set are
  // both ("linux","macos","windows"), so a known value maps 1:1; any other value
  // is left to the "linux" default (never write a value no reader understands).
  let machineHomeBackend: Session["sandboxBackend"] | undefined;
  let machineHomeOs: Session["sandboxOs"] | undefined;
  if (
    payload.targetSandboxId &&
    inheritedBackend === undefined &&
    settings.sandboxOwnershipEnabled &&
    settings.sandboxSelfhostedEnabled
  ) {
    const targetSandbox = await getSandbox(
      db,
      personalResourceSubjectId ? { ...grant, subjectId: personalResourceSubjectId } : grant,
      payload.targetSandboxId,
    );
    if (targetSandbox?.kind === "selfhosted") {
      machineHomeBackend = "selfhosted";
      if (targetSandbox.enrollmentId) {
        const enrollment = await getEnrollment(
          db,
          targetSandbox.workspaceId,
          targetSandbox.enrollmentId,
        );
        if (
          enrollment &&
          (enrollment.os === "macos" || enrollment.os === "windows" || enrollment.os === "linux")
        ) {
          machineHomeOs = enrollment.os;
        }
      }
    }
  }
  // A child of a chat stored on a removed backend (OpenSandbox) is created on
  // this deployment's backend, where its parent's next turn also runs.
  const effectiveSandboxBackend = currentSandboxBackendFor(
    settings,
    inheritedBackend ?? machineHomeBackend ?? payload.sandboxBackend ?? settings.sandboxBackend,
  );
  const effectiveSandboxOs = inheritedSandboxOs ?? machineHomeOs;
  // Never refuses a create: a size this deployment does not offer for the
  // session's box is the standard size.
  const effectiveSandboxSize =
    inheritedSandboxSize ??
    (payload.sandboxSize === "large" && largeSizeOffered(effectiveSandboxBackend)
      ? "large"
      : "standard");
  const effectiveSeedTarget = payload.targetSandboxId
    ? {
        sandboxId: payload.targetSandboxId,
        workingDir: payload.workingDir ?? null,
      }
    : inheritedActiveTarget;
  // A Personal (Only me) machine never runs an organization agent chat, named
  // on create or inherited by a worker, wherever the machine came from: the
  // request, a default, or the parent's box a worker joins.
  if (effectiveSeedTarget && (orgAgent || parentSession?.orgAgent)) {
    await refuseOrgAgentChatMachine(
      db,
      {
        accountId: grant.accountId,
        workspaceId,
        subjectId: personalResourceSubjectId ?? grant.subjectId ?? "",
      },
      effectiveSeedTarget.sandboxId,
    );
  }
  if (
    effectiveSandboxBackend === "selfhosted" &&
    effectiveSeedTarget === null &&
    managedSessionGroupBackend(settings.sandboxBackend, effectiveSandboxBackend) === null
  ) {
    throw new HTTPException(422, {
      message:
        "self-hosted execution runs on a Connected Machine, but no machine was selected or inherited; connect the parent session to a machine or provide machineTarget",
    });
  }
  return {
    sandboxGroupId,
    effectiveSandboxBackend,
    effectiveSandboxOs,
    effectiveSandboxSize,
    effectiveSeedTarget,
  };
}
