import { BROWSER_SESSION_NO_OBSERVATION_PARAMETER } from "@opengeni/contracts";
import type { ComputerSupervisorSessionOptions } from "../computer-supervisor";
import type { BrowserSupervisorSessionOptions } from "../supervisor/types";
import type { BrowserWorkingCopyAuthorityInput } from "../working-copy-adoption";
import { requireToken, sameDigest, sameRfbScope, tokenDigest } from "./access";
import { MAX_TOKEN_GENERATION } from "./limits";
import {
  assertOnlyKeys,
  computerBinding,
  requireBoolean,
  requireFutureTimestamp,
  requireGeneration,
  requireInteger,
  requireOpaqueId,
  requireUuid,
} from "./parameters";
import { parseCreateComputerSession, parseCreateSession, readJsonObject } from "./request-parsing";
import { ProtocolError, success } from "./responses";
import { ControlServerSockets } from "./sockets";
import { parseStateCapture } from "./state-parsing";

const MAX_VIEW_GRANTS_PER_SESSION = 64;
/** One request stays short; the control plane sends the rest in further ones. */
const MAX_STORED_SESSION_REMOVALS = 16;

/** Creating and ending sessions, handing over working copies and issuing view grants. @internal */
export abstract class ControlServerSessions extends ControlServerSockets {
  protected async createSession(request: Request): Promise<Response> {
    const body = parseCreateSession(await readJsonObject(request));
    const acceptsNoObservation =
      new URL(request.url).searchParams.get(BROWSER_SESSION_NO_OBSERVATION_PARAMETER) === "1";
    try {
      return await this.withLifecycleLock(body.browserSessionId, async () => {
        const controlDigest = tokenDigest(body.controlToken);
        const viewDigest = tokenDigest(body.viewToken);
        const current = this.authorities.get(body.browserSessionId);
        if (current) {
          if (current.controllerGeneration !== body.controllerGeneration) {
            throw new ProtocolError(
              "controller_stale",
              "browser session belongs to another controller generation",
              409,
            );
          }
          if (body.tokenGeneration < current.tokenGeneration) {
            throw new ProtocolError("controller_stale", "session token generation is stale", 409);
          }
          if (
            body.tokenGeneration === current.tokenGeneration &&
            (!sameDigest(controlDigest, current.controlDigest) ||
              !sameDigest(viewDigest, current.viewDigest))
          ) {
            throw new ProtocolError(
              "operation_conflict",
              "session token generation is already bound",
              409,
            );
          }
        }
        const sessionOptions: BrowserSupervisorSessionOptions = {
          browserSessionId: body.browserSessionId,
          controllerGeneration: body.controllerGeneration,
          headed: body.headed,
          ...(body.recoverExistingWorkingDirectory
            ? { recoverExistingWorkingDirectory: true }
            : {}),
          workingRuntimeAuthority: {
            tokenGeneration: body.tokenGeneration,
            placementDigest: this.adminDigest.toString("hex"),
            controlDigest: controlDigest.toString("hex"),
            viewDigest: viewDigest.toString("hex"),
          },
          ...(body.initialUrl ? { initialUrl: body.initialUrl } : {}),
          ...(body.restore ? { restore: body.restore } : {}),
          ...(body.transport ? { transport: body.transport } : {}),
          ...(body.networkRoute ? { networkRoute: body.networkRoute } : {}),
          ...(body.linkedComputer ? { linkedComputer: body.linkedComputer } : {}),
          ...(body.linkedComputer && body.transport?.kind !== "attached_chrome"
            ? {
                launchEnvironment: this.requireComputerSupervisor().launchEnvironment(
                  body.linkedComputer,
                ),
              }
            : {}),
          ...(this.browserExecutablePath
            ? { browserExecutablePath: this.browserExecutablePath }
            : {}),
        };
        const created = await this.supervisor.createSession(sessionOptions, {
          acceptsNoObservation,
        });
        // The tab inventory rides along so the caller can show the opened
        // browser without another round trip. It is a read-only convenience:
        // a failed listing leaves the created session intact.
        const targets = await this.supervisor
          .listTargets({
            browserSessionId: created.browserSessionId,
            controllerGeneration: created.controllerGeneration,
          })
          .catch(() => null);
        const rotated = current && body.tokenGeneration > current.tokenGeneration;
        this.authorities.set(body.browserSessionId, {
          browserSessionId: body.browserSessionId,
          controllerGeneration: body.controllerGeneration,
          tokenGeneration: body.tokenGeneration,
          controlDigest,
          viewDigest,
          viewGrants: rotated ? new Map() : (current?.viewGrants ?? new Map()),
        });
        if (rotated) this.closeSessionSockets(body.browserSessionId, 1008, "authorization rotated");
        return success(targets ? { ...created, targets } : created, current ? 200 : 201);
      });
    } finally {
      body.restore?.dataKey.fill(0);
      body.restore?.aad.fill(0);
    }
  }

  /** The exact controller authority a working-copy request claims. It must be
   * the authority the copy's receipt recorded; a different live authority for
   * this browser on this controller refuses the request. */
  private workingCopyAuthority(
    browserSessionId: string,
    body: Record<string, unknown>,
  ): BrowserWorkingCopyAuthorityInput {
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const tokenGeneration = requireInteger(
      body.tokenGeneration,
      "tokenGeneration",
      1,
      MAX_TOKEN_GENERATION,
    );
    const controlDigest = tokenDigest(requireToken(body.controlToken, "controlToken"));
    const viewDigest = tokenDigest(requireToken(body.viewToken, "viewToken"));
    const current = this.authorities.get(browserSessionId);
    if (current && current.controllerGeneration !== controllerGeneration) {
      throw new ProtocolError(
        "controller_stale",
        "browser session belongs to another controller generation",
        409,
      );
    }
    return {
      browserSessionId,
      controllerGeneration,
      authority: {
        tokenGeneration,
        placementDigest: this.adminDigest.toString("hex"),
        controlDigest: controlDigest.toString("hex"),
        viewDigest: viewDigest.toString("hex"),
      },
    };
  }

  protected async inspectWorkingCopy(browserSessionId: string, request: Request) {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["controllerGeneration", "tokenGeneration", "controlToken", "viewToken"]);
    const input = this.workingCopyAuthority(browserSessionId, body);
    return await this.withLifecycleLock(browserSessionId, async () =>
      success(await this.supervisor.inspectWorkingCopy(input)),
    );
  }

  protected async adoptWorkingCopy(browserSessionId: string, request: Request) {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, [
      "controllerGeneration",
      "tokenGeneration",
      "controlToken",
      "viewToken",
      "operationId",
      "manifestDigest",
    ]);
    const input = this.workingCopyAuthority(browserSessionId, body);
    const operationId = requireUuid(body.operationId, "adoption operation id");
    if (typeof body.manifestDigest !== "string" || !/^[0-9a-f]{64}$/u.test(body.manifestDigest)) {
      throw new ProtocolError("invalid_action", "manifestDigest must be a sha256 hex digest", 400);
    }
    const manifestDigest = body.manifestDigest;
    return await this.withLifecycleLock(browserSessionId, async () =>
      success(await this.supervisor.adoptWorkingCopy({ ...input, operationId, manifestDigest })),
    );
  }

  protected async revertWorkingCopyAdoption(
    browserSessionId: string,
    operationId: string,
    request: Request,
  ) {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["controllerGeneration", "tokenGeneration", "controlToken", "viewToken"]);
    const input = this.workingCopyAuthority(browserSessionId, body);
    return await this.withLifecycleLock(browserSessionId, async () =>
      success(await this.supervisor.revertWorkingCopyAdoption({ ...input, operationId })),
    );
  }

  protected async createComputerSession(request: Request): Promise<Response> {
    const supervisor = this.computerSupervisor;
    if (!supervisor)
      throw new ProtocolError("unsupported", "computer controller is unavailable", 422);
    const body = parseCreateComputerSession(await readJsonObject(request));
    return await this.withLifecycleLock(`computer:${body.computerSessionId}`, async () => {
      const controlDigest = tokenDigest(body.controlToken);
      const viewDigest = tokenDigest(body.viewToken);
      const current = this.computerAuthorities.get(body.computerSessionId);
      if (current) {
        if (current.controllerGeneration !== body.controllerGeneration) {
          throw new ProtocolError(
            "controller_stale",
            "computer session belongs to another controller generation",
            409,
          );
        }
        if (body.tokenGeneration < current.tokenGeneration) {
          throw new ProtocolError("controller_stale", "session token generation is stale", 409);
        }
        if (
          body.tokenGeneration === current.tokenGeneration &&
          (!sameDigest(controlDigest, current.controlDigest) ||
            !sameDigest(viewDigest, current.viewDigest))
        ) {
          throw new ProtocolError(
            "operation_conflict",
            "session token generation is already bound",
            409,
          );
        }
      }
      const sessionOptions: ComputerSupervisorSessionOptions = {
        computerSessionId: body.computerSessionId,
        controllerGeneration: body.controllerGeneration,
        ...(body.cursorIdentity ? { cursorIdentity: body.cursorIdentity } : {}),
      };
      const created = await supervisor.createSession(sessionOptions);
      const rotated = current && body.tokenGeneration > current.tokenGeneration;
      this.computerAuthorities.set(body.computerSessionId, {
        computerSessionId: body.computerSessionId,
        controllerGeneration: body.controllerGeneration,
        tokenGeneration: body.tokenGeneration,
        controlDigest,
        viewDigest,
        viewGrants: rotated ? new Map() : (current?.viewGrants ?? new Map()),
      });
      if (rotated) {
        this.closeResourceSockets(
          "computer",
          body.computerSessionId,
          1008,
          "authorization rotated",
        );
      }
      return success(created, current ? 200 : 201);
    });
  }

  protected async createViewGrant(browserSessionId: string, request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["grantId", "controllerGeneration", "token", "expiresAt"]);
    const grantId = requireUuid(body.grantId, "view grant id");
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const token = requireToken(body.token, "view grant token");
    const expiresAt = requireFutureTimestamp(body.expiresAt, "view grant expiry");
    return await this.withLifecycleLock(browserSessionId, async () => {
      const authority = this.authorities.get(browserSessionId);
      if (!authority) {
        throw new ProtocolError("resource_not_found", "browser session not found", 404);
      }
      if (authority.controllerGeneration !== controllerGeneration) {
        throw new ProtocolError("controller_stale", "browser controller generation is stale", 409);
      }
      const reference = {
        browserSessionId,
        controllerGeneration,
      };
      const capabilities = {
        ...(this.supervisor.supportsFencedInputBatches(reference)
          ? { fencedInputBatches: true as const }
          : {}),
        ...(this.supervisor.supportsFocusedInputObservations(reference)
          ? { focusedInputObservations: true as const }
          : {}),
      };
      this.pruneViewGrants(authority);
      const digest = tokenDigest(token);
      const current = authority.viewGrants.get(grantId);
      if (current) {
        if (!sameDigest(current.digest, digest) || current.expiresAt !== expiresAt.value) {
          throw new ProtocolError("operation_conflict", "view grant id is already bound", 409);
        }
        return success({ grantId, expiresAt: current.expiresAt, ...capabilities });
      }
      if (authority.viewGrants.size >= MAX_VIEW_GRANTS_PER_SESSION) {
        throw new ProtocolError(
          "resource_unavailable",
          "active view grant capacity is exhausted",
          503,
        );
      }
      authority.viewGrants.set(grantId, {
        id: grantId,
        digest,
        expiresAt: expiresAt.value,
        expiresAtMs: expiresAt.milliseconds,
      });
      return success({ grantId, expiresAt: expiresAt.value, ...capabilities }, 201);
    });
  }

  protected async createComputerViewGrant(
    computerSessionId: string,
    request: Request,
  ): Promise<Response> {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, [
      "grantId",
      "controllerGeneration",
      "token",
      "expiresAt",
      "targetId",
      "targetGeneration",
      "inputAllowed",
    ]);
    const grantId = requireUuid(body.grantId, "view grant id");
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const token = requireToken(body.token, "view grant token");
    const expiresAt = requireFutureTimestamp(body.expiresAt, "view grant expiry");
    const hasScope =
      body.targetId !== undefined ||
      body.targetGeneration !== undefined ||
      body.inputAllowed !== undefined;
    const rfbScope = hasScope
      ? {
          targetId: requireOpaqueId(body.targetId, "RFB target id"),
          targetGeneration: requireGeneration(body.targetGeneration),
          inputAllowed: requireBoolean(body.inputAllowed, "RFB input scope"),
        }
      : null;
    return await this.withLifecycleLock(`computer:${computerSessionId}`, async () => {
      const authority = this.computerAuthorities.get(computerSessionId);
      if (!authority) {
        throw new ProtocolError("resource_not_found", "computer session not found", 404);
      }
      if (authority.controllerGeneration !== controllerGeneration) {
        throw new ProtocolError("controller_stale", "computer controller generation is stale", 409);
      }
      if (rfbScope) {
        await this.computerSupervisor!.rfbPort(
          computerBinding(authority),
          rfbScope.targetId,
          rfbScope,
        );
      }
      this.pruneViewGrants(authority);
      const digest = tokenDigest(token);
      const current = authority.viewGrants.get(grantId);
      if (current) {
        if (!sameDigest(current.digest, digest) || current.expiresAt !== expiresAt.value) {
          throw new ProtocolError("operation_conflict", "view grant id is already bound", 409);
        }
        if (rfbScope) {
          if (current.rfbScope !== null && !sameRfbScope(current.rfbScope, rfbScope)) {
            throw new ProtocolError("operation_conflict", "RFB grant scope is already bound", 409);
          }
          current.rfbScope = rfbScope;
        }
        return success({
          grantId,
          expiresAt: current.expiresAt,
          scopedRfbInput: true,
          ...(current.rfbScope ?? {}),
        });
      }
      if (authority.viewGrants.size >= MAX_VIEW_GRANTS_PER_SESSION) {
        throw new ProtocolError(
          "resource_unavailable",
          "active view grant capacity is exhausted",
          503,
        );
      }
      authority.viewGrants.set(grantId, {
        id: grantId,
        digest,
        expiresAt: expiresAt.value,
        expiresAtMs: expiresAt.milliseconds,
        rfbScope,
      });
      return success(
        { grantId, expiresAt: expiresAt.value, scopedRfbInput: true, ...(rfbScope ?? {}) },
        201,
      );
    });
  }

  protected async captureState(browserSessionId: string, request: Request): Promise<Response> {
    const body = parseStateCapture(await readJsonObject(request), browserSessionId);
    try {
      return await this.withLifecycleLock(browserSessionId, async () =>
        success(await this.supervisor.captureState(body)),
      );
    } finally {
      body.dataKey.fill(0);
      body.aad.fill(0);
    }
  }

  protected async endSession(browserSessionId: string, request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, [
      "controllerGeneration",
      "removeState",
      "discardWorkingRuntime",
      "setAsideInterruptedLaunch",
    ]);
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const removeState = requireBoolean(body.removeState, "removeState");
    const discardWorkingRuntime =
      body.discardWorkingRuntime === undefined
        ? false
        : requireBoolean(body.discardWorkingRuntime, "discardWorkingRuntime");
    const setAsideInterruptedLaunch =
      body.setAsideInterruptedLaunch === undefined
        ? false
        : requireBoolean(body.setAsideInterruptedLaunch, "setAsideInterruptedLaunch");
    return await this.withLifecycleLock(browserSessionId, async () => {
      await this.supervisor.endSession(
        { browserSessionId, controllerGeneration },
        { removeState, discardWorkingRuntime, setAsideInterruptedLaunch },
      );
      // Validate and complete the bound lifecycle transition before disrupting
      // viewers. A stale admin lifecycle request must not close a live session.
      this.closeSessionSockets(browserSessionId, 1001, "browser session ended");
      const authority = this.authorities.get(browserSessionId);
      if (authority?.controllerGeneration === controllerGeneration) {
        this.authorities.delete(browserSessionId);
      }
      return success({ ended: true });
    });
  }

  /** Remove the files of finished browser sessions the control plane names.
   * One that cannot be removed now is left out of the receipt, and a later
   * pass names it again. */
  protected async removeStoredSessions(request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["browserSessionIds"]);
    const ids = body.browserSessionIds;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_STORED_SESSION_REMOVALS)
      throw new ProtocolError("invalid_action", "browserSessionIds is invalid", 400);
    const usesProfile = await this.supervisor.profileUse();
    const removed: string[] = [];
    for (const id of new Set(ids.map((value) => requireUuid(value, "browser session id")))) {
      try {
        const gone = await this.withLifecycleLock(
          id,
          async () => await this.supervisor.removeStoredSession(id, usesProfile),
        );
        if (gone) removed.push(id);
      } catch (error) {
        console.warn("browserd.stored_session_removal_failed", {
          browserSessionId: id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return success({ removed });
  }

  protected async endComputerSession(
    computerSessionId: string,
    request: Request,
  ): Promise<Response> {
    const supervisor = this.computerSupervisor;
    if (!supervisor)
      throw new ProtocolError("unsupported", "computer controller is unavailable", 422);
    const body = await readJsonObject(request);
    assertOnlyKeys(body, ["controllerGeneration", "removeState"]);
    const controllerGeneration = requireGeneration(body.controllerGeneration);
    const removeState = requireBoolean(body.removeState, "removeState");
    return await this.withLifecycleLock(`computer:${computerSessionId}`, async () => {
      await supervisor.endSession({ computerSessionId, controllerGeneration }, { removeState });
      this.closeResourceSockets("computer", computerSessionId, 1001, "computer session ended");
      const authority = this.computerAuthorities.get(computerSessionId);
      if (authority?.controllerGeneration === controllerGeneration) {
        this.computerAuthorities.delete(computerSessionId);
      }
      return success({ ended: true });
    });
  }
}
