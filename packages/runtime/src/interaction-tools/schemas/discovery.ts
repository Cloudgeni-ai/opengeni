import { BrowserIdentity, BrowserSession, ComputerSession } from "@opengeni/contracts";
import { z } from "zod";

export const DiscoveryInput = z
  .object({
    scope: z.enum(["current_session", "workspace", "attached_browsers"]).optional(),
    includeTerminal: z.boolean().optional(),
    includeArchivedIdentities: z.boolean().optional(),
    includeDisconnectedDevices: z.boolean().optional(),
  })
  .strict();

/** An attached Chrome profile as the model needs it to choose one: identity,
 * labels, the computer it is on (marked when it is the one this session runs
 * on), state and any capability it lacks. Enrollment, generation and timestamp
 * bookkeeping stay out. */
export const AgentAttachedBrowser = z
  .object({
    id: z.string().uuid(),
    name: z.string().max(200),
    profileLabel: z.string().max(200).optional(),
    machine: z.string().optional(),
    onThisMachine: z.literal(true).optional(),
    browserName: z.string().max(100),
    platform: z.enum(["linux", "macos", "windows"]),
    state: z.enum(["connected", "disconnected"]),
    tabCount: z.number().int().nonnegative(),
    unsupported: z.array(z.string().max(64)).min(1).optional(),
  })
  .strict();

/** An online machine that can host the extension but has no attached profile. */
export const AgentAttachedBrowserBridge = z
  .object({
    enrollmentId: z.string().uuid(),
    machine: z.string().optional(),
    onThisMachine: z.literal(true).optional(),
    connectedProfileCount: z.number().int().nonnegative(),
  })
  .strict();

/**
 * One of the person's Connected Machines this chat can use, with whether it is
 * online and has a screen, and the placement computer_open and browser_open
 * take to use it. onThisMachine marks the one this chat runs on now.
 */
export const AgentMachine = z
  .object({
    name: z.string(),
    os: z.string(),
    state: z.enum([
      "online",
      "reconnecting",
      "offline",
      "consent_required",
      "display_unavailable",
      "enrolling",
    ]),
    hasDisplay: z.boolean(),
    placement: z.object({ kind: z.literal("connected_machine"), sandboxId: z.string() }).strict(),
    onThisMachine: z.literal(true).optional(),
  })
  .strict();

export const DiscoveryOutput = z
  .object({
    browserRevision: z.number().int().nonnegative(),
    computerRevision: z.number().int().nonnegative(),
    identityRevision: z.number().int().nonnegative(),
    attachedBrowserRevision: z.number().int().nonnegative(),
    machines: z.array(AgentMachine).optional(),
    browsers: z.array(BrowserSession),
    computers: z.array(ComputerSession),
    identities: z.array(BrowserIdentity),
    attachedBrowserBridges: z.array(AgentAttachedBrowserBridge),
    attachedBrowsers: z.array(AgentAttachedBrowser),
  })
  .strict();
