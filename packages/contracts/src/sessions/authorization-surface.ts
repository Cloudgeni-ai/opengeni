import { z } from "zod";
import { defineSchema } from "../define-schema";

// ============ embedding host session authorization ============
//
// Workspace permissions answer whether a principal may use an Opengeni
// capability. An embedding host can additionally own per-session visibility
// (ownership, sharing, nested workspaces, revocation). This port is the one
// host-neutral boundary for that second decision. Inputs contain Opengeni ids
// and immutable, non-secret authority only; host records and policy details
// never cross the boundary.

export const SessionAuthorizationSurface = /* @__PURE__ */ defineSchema(() =>
  z.enum(["http", "core", "stream", "first_party_mcp", "codemode"]),
);

export type SessionAuthorizationSurface = z.infer<typeof SessionAuthorizationSurface>;
