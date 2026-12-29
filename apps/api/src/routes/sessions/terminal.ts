import {
  PtyCloseRequest,
  PtyOpenRequest,
  PtyResizeRequest,
  PtyWriteRequest,
  TerminalExecRequest,
  type TerminalPtyExitedPayload,
  type TerminalPtyOutputDeltaPayload,
  type TerminalPtyStartedPayload,
} from "@opengeni/contracts";
import {
  type AppendEventInput,
  type SandboxOpenPtySessionRow,
  type SandboxPtyProcessIdentity,
  type SandboxRetainedProcess,
  getOpenPtySession,
  getRetainedProcess,
  insertPtySession,
  updatePtySessionActivity,
} from "@opengeni/db";
import { getRetainedProviderCommand } from "@opengeni/db/retained-provider-commands";
import { appendAndPublishEvents } from "@opengeni/events";
import { usesAgentTransport } from "@opengeni/runtime/sandbox";
import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { type ChannelAContext, type ChannelAHandle } from "../../sandbox/channel-a/types";
import { withChannelA } from "../../sandbox/channel-a";
import { parseChannelABody } from "./projection";
import type { SessionRouteDeps, SessionRouteHelpers } from "./route-context";

const ptyIdentity = (pty: SandboxOpenPtySessionRow): SandboxPtyProcessIdentity => ({
  leaseId: pty.leaseId,
  sandboxGroupId: pty.sandboxGroupId,
  retainedProcessId: pty.retainedProcessId,
  openAdmissionId: pty.openAdmissionId,
  execSessionId: pty.execSessionId,
  leaseEpoch: pty.leaseEpoch,
  providerBackend: pty.providerBackend,
  providerInstanceId: pty.providerInstanceId,
  routeKind: pty.routeKind,
  routeTargetId: pty.routeTargetId,
  routeEpoch: pty.routeEpoch,
});

const drainOpenedPty = async (handle: ChannelAHandle, execSessionId: number): Promise<void> => {
  let chars = "\u0004";
  while (handle.routingSession.hasRetainedProcess(execSessionId)) {
    await handle.routingSession.writeStdinForProcessControl({
      sessionId: execSessionId,
      chars,
      yieldTimeMs: 250,
      maxOutputTokens: 128,
    });
    chars = "";
  }
};

const failPtyPersistenceAndDrain = (persistenceError: unknown, drainError: unknown): never => {
  throw new AggregateError(
    [persistenceError, drainError],
    "PTY persistence failed and the exact opened process could not be drained",
    { cause: drainError },
  );
};

export function registerTerminalRoutes(
  app: Hono,
  deps: SessionRouteDeps,
  helpers: SessionRouteHelpers,
): void {
  const { db, bus } = deps;
  const { channelAServices, channelAPreamble } = helpers;
  const adoptPtyProcess = async (
    ctx: ChannelAContext,
    handle: ChannelAHandle,
    pty: SandboxOpenPtySessionRow,
  ): Promise<SandboxRetainedProcess> => {
    if (!handle.lease) {
      throw new HTTPException(409, {
        message: "durable interactive terminals require a session-home provider lease",
      });
    }
    const process = await getRetainedProcess(db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      processId: pty.retainedProcessId,
    });
    if (
      !process ||
      process.state !== "active" ||
      process.ownerActorKind !== "direct" ||
      process.accountId !== ctx.accountId ||
      process.leaseId !== pty.leaseId ||
      process.sandboxGroupId !== pty.sandboxGroupId ||
      process.parentAdmissionId !== pty.openAdmissionId ||
      process.leaseEpoch !== pty.leaseEpoch ||
      process.providerBackend !== pty.providerBackend ||
      process.providerInstanceId !== pty.providerInstanceId ||
      process.routeKind !== pty.routeKind ||
      process.routeTargetId !== pty.routeTargetId ||
      process.routeEpoch !== pty.routeEpoch ||
      process.providerSessionId !== pty.execSessionId ||
      // Only a persistable home backend can currently be reconstructed by an
      // API request without consulting the mutable active pointer.
      process.routeTargetId !== null ||
      handle.lease.id !== process.leaseId ||
      handle.lease.sandboxGroupId !== process.sandboxGroupId ||
      handle.lease.leaseEpoch !== process.leaseEpoch ||
      handle.lease.backend !== process.providerBackend ||
      handle.lease.instanceId !== process.providerInstanceId
    ) {
      throw new HTTPException(409, {
        message: "pty retained-process identity is stale; reopen the terminal",
      });
    }
    const providerCommand = await getRetainedProviderCommand(db, {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      processId: process.id,
    });
    handle.routingSession.adoptRetainedProcess({
      process: {
        id: process.id,
        providerSessionId: process.providerSessionId,
        ...(providerCommand ? { providerCommand } : {}),
      },
      backend: {
        sandboxId: null,
        leaseEpoch: process.leaseEpoch,
        providerInstanceId: process.providerInstanceId,
        activeEpoch: process.routeEpoch,
      },
    });
    return process;
  };

  const emitPtyExited = async (
    ctx: ChannelAContext,
    ptyId: string,
    process: SandboxRetainedProcess,
  ): Promise<void> => {
    const exited: TerminalPtyExitedPayload = {
      ptyId,
      exitCode: process.exitCode,
      reason: process.state === "exited" ? "exit" : "lost",
    };
    await appendAndPublishEvents(db, bus, ctx.workspaceId, ctx.session.id, [
      { type: "terminal.pty.exited", payload: exited },
    ]);
  };

  // ── Terminal: synchronous exec ────────────────────────────────────────────
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/exec", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.exec");
    const req = await parseChannelABody(c, TerminalExecRequest);
    const out = await withChannelA(channelAServices, ctx, ({ service }) =>
      service.terminalExec(req),
    );
    return c.json(out);
  });

  // ── Terminal: interactive PTY control (output rides A1) ───────────────────
  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/pty", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.pty.open");
    const req = await parseChannelABody(c, PtyOpenRequest);
    // A durable PTY is a provider process retained under the session-home lease.
    // Agent-transport routes (Connected Machines and compute sandboxes) serve
    // interactive terminals as relay streams from the agent instead (the
    // viewer's `relay-pty` transport), so they are refused here before any PTY
    // is opened.
    if (usesAgentTransport(ctx.session.sandboxBackend) || ctx.session.activeSandboxId !== null) {
      throw new HTTPException(409, {
        message:
          "durable interactive terminals require the session-home provider route and are unavailable on active swaps or non-persistable routes; use synchronous exec or attach the session home sandbox",
      });
    }
    const ptyId = crypto.randomUUID();
    const out = await withChannelA(channelAServices, ctx, async (handle) => {
      if (!handle.lease) {
        throw new HTTPException(409, {
          message: "durable interactive terminals require a session-home provider lease",
        });
      }
      const { service } = handle;
      const opened = await service.ptyOpen(req, ptyId);
      const execSessionId = opened.execSessionId;
      const retained =
        execSessionId === null
          ? null
          : handle.routingSession.retainedProcessIdentity(execSessionId);
      const process = retained
        ? await getRetainedProcess(db, {
            workspaceId: ctx.workspaceId,
            sessionId: ctx.session.id,
            processId: retained.id,
          })
        : null;
      if (
        execSessionId === null ||
        !retained ||
        !process ||
        process.state !== "active" ||
        process.ownerActorKind !== "direct" ||
        process.providerSessionId !== execSessionId ||
        process.routeTargetId !== null ||
        process.leaseId !== handle.lease.id ||
        process.sandboxGroupId !== handle.lease.sandboxGroupId ||
        process.leaseEpoch !== handle.lease.leaseEpoch ||
        process.providerBackend !== handle.lease.backend ||
        process.providerInstanceId !== handle.lease.instanceId
      ) {
        if (execSessionId !== null && handle.routingSession.hasRetainedProcess(execSessionId)) {
          await drainOpenedPty(handle, execSessionId);
        }
        throw new HTTPException(409, {
          message: "interactive terminal did not acquire durable process authority",
        });
      }
      const identity: SandboxPtyProcessIdentity = {
        leaseId: process.leaseId,
        sandboxGroupId: process.sandboxGroupId,
        retainedProcessId: process.id,
        openAdmissionId: process.parentAdmissionId,
        execSessionId: process.providerSessionId,
        leaseEpoch: process.leaseEpoch,
        providerBackend: process.providerBackend,
        providerInstanceId: process.providerInstanceId,
        routeKind: process.routeKind,
        routeTargetId: process.routeTargetId,
        routeEpoch: process.routeEpoch,
      };
      try {
        await insertPtySession(db, {
          id: ptyId,
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          sessionId: ctx.session.id,
          identity,
          cols: req.cols,
          rows: req.rows,
          shell: opened.shell,
          cwd: req.cwd,
          openedBy: ctx.subjectId,
        });
      } catch (persistenceError) {
        try {
          await drainOpenedPty(handle, execSessionId);
        } catch (drainError) {
          failPtyPersistenceAndDrain(persistenceError, drainError);
        }
        throw persistenceError;
      }
      // Emit terminal.pty.started + any initial banner output on A1.
      const started: TerminalPtyStartedPayload = {
        ptyId,
        cols: req.cols,
        rows: req.rows,
        shell: opened.shell,
        cwd: req.cwd,
      };
      const events: AppendEventInput[] = [{ type: "terminal.pty.started", payload: started }];
      if (opened.initialOutput) {
        const delta: TerminalPtyOutputDeltaPayload = {
          ptyId,
          stream: "stdout",
          chunk: opened.initialOutput,
          seq: 0,
        };
        events.push({ type: "terminal.pty.output.delta", payload: delta });
      }
      await appendAndPublishEvents(db, bus, ctx.workspaceId, ctx.session.id, events);
      return opened.response;
    });
    return c.json(out, 201);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/pty/write", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.pty.write");
    const req = await parseChannelABody(c, PtyWriteRequest);
    const pty = await getOpenPtySession(db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      ptyId: req.ptyId,
    });
    if (!pty) {
      throw new HTTPException(404, { message: "pty not found or closed" });
    }
    let seq = 1;
    await withChannelA(channelAServices, ctx, async (handle) => {
      await adoptPtyProcess(ctx, handle, pty);
      let output: string;
      try {
        output = await handle.service.ptyWrite(req, pty.execSessionId, req.data);
      } catch (error) {
        const terminal = await getRetainedProcess(db, {
          workspaceId: ctx.workspaceId,
          sessionId: ctx.session.id,
          processId: pty.retainedProcessId,
        });
        if (terminal && terminal.state !== "active") {
          await emitPtyExited(ctx, req.ptyId, terminal);
        }
        throw error;
      }
      const updated = await updatePtySessionActivity(db, {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: ctx.session.id,
        ptyId: req.ptyId,
        identity: ptyIdentity(pty),
      });
      if (!updated) {
        const terminal = await getRetainedProcess(db, {
          workspaceId: ctx.workspaceId,
          sessionId: ctx.session.id,
          processId: pty.retainedProcessId,
        });
        if (terminal && terminal.state !== "active") {
          await emitPtyExited(ctx, req.ptyId, terminal);
          return;
        }
        throw new HTTPException(409, {
          message: "pty identity changed while input was in flight; reopen the terminal",
        });
      }
      if (output) {
        const delta: TerminalPtyOutputDeltaPayload = {
          ptyId: req.ptyId,
          stream: "stdout",
          chunk: output,
          seq: seq++,
        };
        await appendAndPublishEvents(db, bus, ctx.workspaceId, ctx.session.id, [
          { type: "terminal.pty.output.delta", payload: delta },
        ]);
      }
    });
    return c.body(null, 204);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/pty/resize", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.pty.resize");
    const req = await parseChannelABody(c, PtyResizeRequest);
    const pty = await getOpenPtySession(db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      ptyId: req.ptyId,
    });
    if (!pty) {
      throw new HTTPException(404, { message: "pty not found or closed" });
    }
    await withChannelA(channelAServices, ctx, async (handle) => {
      await adoptPtyProcess(ctx, handle, pty);
      await handle.service.ptyResize(req, pty.execSessionId);
      const updated = await updatePtySessionActivity(db, {
        accountId: ctx.accountId,
        workspaceId: ctx.workspaceId,
        sessionId: ctx.session.id,
        ptyId: req.ptyId,
        identity: ptyIdentity(pty),
        cols: req.cols,
        rows: req.rows,
      });
      if (!updated) {
        throw new HTTPException(409, {
          message: "pty identity changed while resize was in flight; reopen the terminal",
        });
      }
    });
    return c.body(null, 204);
  });

  app.post("/v1/workspaces/:workspaceId/sessions/:sessionId/terminal/pty/close", async (c) => {
    const ctx = await channelAPreamble(c, "terminal:attach", "terminal.pty.close");
    const req = await parseChannelABody(c, PtyCloseRequest);
    const pty = await getOpenPtySession(db, {
      workspaceId: ctx.workspaceId,
      sessionId: ctx.session.id,
      ptyId: req.ptyId,
    });
    // Idempotent: closing an already-closed/absent PTY is a 204 no-op.
    if (pty) {
      await withChannelA(channelAServices, ctx, async (handle) => {
        await adoptPtyProcess(ctx, handle, pty);
        await handle.service.ptyClose(req, pty.execSessionId);
        const terminal = await getRetainedProcess(db, {
          workspaceId: ctx.workspaceId,
          sessionId: ctx.session.id,
          processId: pty.retainedProcessId,
        });
        if (!terminal || terminal.state === "active") {
          throw new HTTPException(409, {
            message: "pty close is pending exact provider exit proof; retry",
          });
        }
        await emitPtyExited(ctx, req.ptyId, terminal);
      });
    }
    return c.body(null, 204);
  });
}
