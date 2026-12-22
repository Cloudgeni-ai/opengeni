import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";

/** Bound on why an agent calls, shown on the ring screen and in the chat. */
export const AGENT_CALL_REASON_MAX_CHARS = 120;

/** Where an agent's call to a person stands. */
export const AgentCallState = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    /** The person's phones are ringing. */
    "ringing",
    /** They picked up: the chat's voice call opens with the reason. */
    "answered",
    /** They declined it. */
    "declined",
    /** Nobody answered before it stopped ringing. */
    "missed",
    /** The agent's turn ended while it rang. */
    "cancelled",
  ]),
);

export type AgentCallState = z.infer<typeof AgentCallState>;

/**
 * An agent ringing a person's phones (docs/design/agent-calls.md). Only the
 * person called can read, answer or decline it.
 */
export const AgentCall = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: primitives.uuid,
      workspaceId: primitives.uuid,
      sessionId: primitives.uuid,
      /** Who the ring screen shows as calling (the chat, or the member it works for). */
      callerLabel: z.string().max(200).nullable(),
      reason: z.string().min(1).max(200),
      state: AgentCallState,
      ringUntil: primitives.dateTime,
      createdAt: primitives.dateTime,
      endedAt: z.string().datetime().nullable(),
      /** Whether this phone (app session) took the call; null when unknown. */
      answeredHere: z.boolean().nullable(),
    })
    .strict(),
);

export type AgentCall = z.infer<typeof AgentCall>;

/** Answering or declining from a phone; `device` tells the other phones it was taken elsewhere. */
export const AgentCallActionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ device: z.string().trim().min(1).max(300).optional() }).strict(),
);

export type AgentCallActionRequest = z.infer<typeof AgentCallActionRequest>;

/**
 * Phones a product embedding Opengeni rings for agent calls itself, from the
 * `session.agentCall.ringing` webhook with its own push credentials. The
 * person states them through the product (its backend acting as them), and
 * agents count them alongside the person's Opengeni app phones.
 */
export const AgentCallHostPhones = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** How many of the person's phones the product rings for agents. */
      phones: z.number().int().min(1).max(20),
      /** Whether agents working for other members of a shared workspace may ring them too. */
      teammates: z.boolean(),
      updatedAt: primitives.dateTime,
    })
    .strict(),
);

export type AgentCallHostPhones = z.infer<typeof AgentCallHostPhones>;

/** State the phones the product rings for agent calls; `phones: 0` removes them. */
export const SetAgentCallHostPhonesRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      phones: z.number().int().min(0).max(20),
      teammates: z.boolean().optional(),
    })
    .strict(),
);

export type SetAgentCallHostPhonesRequest = z.infer<typeof SetAgentCallHostPhonesRequest>;

/** The phones the product rings for this person; null when none. */
export const AgentCallHostPhonesResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({ hostPhones: AgentCallHostPhones.nullable() }).strict(),
);

export type AgentCallHostPhonesResponse = z.infer<typeof AgentCallHostPhonesResponse>;

/**
 * `session.agentCall.ringing`: the agent is ringing a person. Products that
 * deliver their own pushes ring their app from this event.
 */
export const SessionAgentCallRingingPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      callId: primitives.uuid,
      calleeSubjectId: z.string().min(1).max(300),
      callerLabel: z.string().max(200).nullable(),
      reason: z.string().min(1).max(200),
      ringUntil: primitives.dateTime,
      /** How many of the person's phones Opengeni rang itself. */
      devices: z.number().int().min(0),
    })
    .strict(),
);

export type SessionAgentCallRingingPayload = z.infer<typeof SessionAgentCallRingingPayload>;

/** `session.agentCall.settled`: how the call ended its ring. */
export const SessionAgentCallSettledPayload = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      callId: primitives.uuid,
      calleeSubjectId: z.string().min(1).max(300),
      reason: z.string().min(1).max(200),
      outcome: AgentCallState.exclude(["ringing"]),
    })
    .strict(),
);

export type SessionAgentCallSettledPayload = z.infer<typeof SessionAgentCallSettledPayload>;
