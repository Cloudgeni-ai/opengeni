import { EPHEMERAL_CHROMIUM_DRIVER_ID } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import { attachedDeviceGenerationMatches } from "../attached-browser-devices";
import { type Database, withRlsContext } from "../database";
import { advanceWorkspaceInteractionRevision } from "../interaction-revisions";
import { lockBrowserSession } from "./rows";
import { type InteractionUse, linkUsingChat, lockChatToLink, usedBrowser } from "./use";

/** Record the display a controller reports after relaunching an active
 * browser in place (recovery of a lost controller). Only the generation that
 * relaunched it may write, so a newer generation's value is never overwritten.
 * Returns whether the stored value changed. */
export async function recordBrowserSessionDisplay(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId: string;
    controllerGeneration: string;
    display: "window" | "offscreen" | null;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
        const [updated] = await tx
          .update(schema.browserSessions)
          .set({ display: input.display, updatedAt: new Date() })
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
              eq(schema.browserSessions.lifecycle, "active"),
              eq(schema.browserSessions.controllerGeneration, input.controllerGeneration),
              sql`${schema.browserSessions.display} is distinct from ${input.display}`,
            ),
          )
          .returning({ id: schema.browserSessions.id });
        if (!updated) return false;
        await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
        return true;
      }),
  );
}

export async function touchBrowserSessionController(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId: string;
    controllerGeneration: string;
  } & InteractionUse,
): Promise<boolean> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        const [observed] = await tx
          .select()
          .from(schema.browserSessions)
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
              eq(schema.browserSessions.lifecycle, "active"),
              eq(schema.browserSessions.controllerGeneration, input.controllerGeneration),
            ),
          )
          .limit(1);
        if (!observed) return false;
        if (observed.placementKind === "attached_device") {
          if (!observed.deviceId || !observed.placementInstanceId) return false;
          const current = await attachedDeviceGenerationMatches(tx, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            deviceWorkspaceId: observed.deviceWorkspaceId ?? input.workspaceId,
            deviceId: observed.deviceId,
            placementInstanceId: observed.placementInstanceId,
          });
          if (!current) return false;
        }
        const used = usedBrowser(input.workspaceId, input.browserSessionId);
        const linkChat = await lockChatToLink(tx, used, input);
        if (observed.controllerHostSandboxGroupId) {
          // Match the reaper's exact lease -> holder -> BrowserSession lock
          // order. The pre-lock observation is only a locator; every authority
          // predicate is repeated below while the corresponding row is locked.
          const lease = await tx.execute<{ id: string }>(sql`
            select lease.id
            from sandbox_leases lease
            join browser_sessions browser
              on browser.account_id = lease.account_id
             and browser.workspace_id = lease.workspace_id
             and browser.controller_host_sandbox_group_id = lease.sandbox_group_id
            where browser.account_id = ${input.accountId}
              and browser.workspace_id = ${input.workspaceId}
              and browser.id = ${input.browserSessionId}
              and browser.lifecycle = 'active'
              and browser.controller_generation = ${input.controllerGeneration}
              and browser.placement_instance_id = lease.instance_id
            for update of lease
          `);
          if (!lease[0]) return false;
          const holder = await tx.execute<{ id: string }>(sql`
          update sandbox_lease_holders holder set last_heartbeat_at = now()
          from sandbox_leases lease
          where lease.id = holder.lease_id
            and holder.account_id = ${input.accountId}
            and holder.workspace_id = ${input.workspaceId}
            and holder.kind = 'interaction'
            and holder.holder_id = ${`browser-session:${input.browserSessionId}`}
            and lease.workspace_id = ${input.workspaceId}
            and lease.sandbox_group_id = ${observed.controllerHostSandboxGroupId}
            and lease.instance_id = ${observed.placementInstanceId}
          returning holder.id
        `);
          if (!holder[0]) return false;
        }
        await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
        const now = new Date();
        const [updated] = await tx
          .update(schema.browserSessions)
          .set({
            controllerHeartbeatAt: now,
            lastUsedAt: now,
            ...(input.usedByPerson ? { personLastUsedAt: now } : {}),
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.id, input.browserSessionId),
              eq(schema.browserSessions.lifecycle, "active"),
              eq(schema.browserSessions.controllerGeneration, input.controllerGeneration),
            ),
          )
          .returning({ id: schema.browserSessions.id });
        if (updated && linkChat && input.usingChat) await linkUsingChat(tx, used, input.usingChat);
        return updated !== undefined;
      }),
  );
}

/** Retire only the exact ephemeral generation proven absent by its authenticated
 * controller. No profile restore, replacement creation or operation replay. */
export async function markEphemeralBrowserSessionLost(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    browserSessionId: string;
    controllerGeneration: string;
  },
): Promise<boolean> {
  return await withRlsContext(
    db,
    input,
    async (scopedDb) =>
      await scopedDb.transaction(async (txRaw) => {
        const tx = txRaw as unknown as Database;
        await lockBrowserSession(tx, input.workspaceId, input.browserSessionId);
        const rows = await tx
          .update(schema.browserSessions)
          .set({
            lifecycle: "lost",
            failureCode: "ephemeral_context_lost",
            controllerId: null,
            controllerGeneration: null,
            placementInstanceId: null,
            controllerHeartbeatAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(schema.browserSessions.id, input.browserSessionId),
              eq(schema.browserSessions.workspaceId, input.workspaceId),
              eq(schema.browserSessions.driverId, EPHEMERAL_CHROMIUM_DRIVER_ID),
              eq(schema.browserSessions.controllerGeneration, input.controllerGeneration),
              eq(schema.browserSessions.lifecycle, "active"),
            ),
          )
          .returning({ id: schema.browserSessions.id });
        if (rows.length)
          await advanceWorkspaceInteractionRevision(tx, input.accountId, input.workspaceId);
        return rows.length > 0;
      }),
  );
}
