import { z } from "zod";
import { defineSchema } from "../define-schema";
import type { AgentCapabilityId } from "./capabilities";

/** Product words for UI and docs. Meaning is fixed by the ids. */
export const AGENT_CAPABILITY_DESCRIPTIONS: Readonly<
  Record<AgentCapabilityId, { label: string; description: string }>
> = {
  webSearch: { label: "Web search", description: "Search the public web for current information." },
  humanInput: {
    label: "Ask questions",
    description: "Ask the person for a decision or missing detail.",
  },
  notifications: {
    label: "Notifications",
    description: "Notify the person's phone, call them, and tidy their inbox.",
  },
  skills: {
    label: "Skills",
    description: "Read installed Skills; with manage, also save, install, and publish them.",
  },
  goals: {
    label: "Goals",
    description: "Work toward a goal across many turns, and track linked work and who it waits on.",
  },
  subagents: {
    label: "Subagents",
    description: "Start, message, and follow other sessions; see available models.",
  },
  knowledge: {
    label: "Knowledge",
    description: "Search and save workspace knowledge, task notes, and instructions.",
  },
  schedules: { label: "Automations", description: "Create and manage automations." },
  artifacts: {
    label: "Artifacts and apps",
    description: "Publish files, documents, and apps people can open.",
  },
  browser: { label: "Browser and computer", description: "Use a browser or desktop computer." },
  secrets: {
    label: "Secrets",
    description: "Use saved passwords, keys, and codes by reference, and save new ones.",
  },
  media: { label: "Images and video", description: "Generate images and videos." },
  workspaceFiles: {
    label: "Workspace files",
    description: "Read files uploaded to the workspace.",
  },
  workspaceConnectors: {
    label: "Workspace connectors",
    description: "Use the workspace's connected apps and integrations.",
  },
  workspaceAdmin: {
    label: "Workspace admin",
    description: "Manage projects, rigs, machines, and connector setup.",
  },
  privacyFacts: {
    label: "Privacy facts",
    description: "Answer privacy, data-handling, and model questions from this deployment's facts.",
  },
};

// ---------------------------------------------------------------------------
// Prompt modules
// ---------------------------------------------------------------------------

/**
 * Sections of the modular operational contract (sessions with an agent
 * configuration). The order is the composition order. `base_behavior` and
 * `runtime_mechanics` are always present; every other module is included only
 * when its capability or resource is present. The model-context inspector
 * reports them as metadata on the `operational_contract` layer.
 * `workspace_environment` and `attachments` are retired (never rendered) and
 * stay listed only so stored model-context snapshots still parse.
 */
export const AGENT_PROMPT_MODULE_IDS = [
  "base_behavior",
  "runtime_mechanics",
  "renderer_markdown",
  "sandbox",
  "connected_machine",
  "repositories",
  "workspace_environment",
  "rig",
  "artifacts",
  "media",
  "goals",
  "subagents",
  "knowledge",
  "skills",
  "secrets",
  "admin",
  "attachments",
  "unattended",
] as const;

export const AgentPromptModuleId = /* @__PURE__ */ defineSchema(() =>
  z.enum(AGENT_PROMPT_MODULE_IDS),
);

export type AgentPromptModuleId = z.infer<typeof AgentPromptModuleId>;

export const AGENT_PROMPT_MODULE_TITLES: Readonly<Record<AgentPromptModuleId, string>> = {
  base_behavior: "Base behavior",
  runtime_mechanics: "Runtime mechanics",
  renderer_markdown: "Markdown rendering",
  sandbox: "Sandbox",
  connected_machine: "Connected Machine",
  repositories: "Repositories and Git",
  workspace_environment: "Workspace environment",
  rig: "Sandbox environment",
  artifacts: "Documents, files, and visuals",
  media: "Images and video",
  goals: "Goals",
  subagents: "Session coordination",
  knowledge: "Knowledge",
  skills: "Skills",
  secrets: "Secrets",
  admin: "Integration setup",
  attachments: "Attached files",
  unattended: "Unattended session",
};

/** The prompt module each capability owns; capabilities absent here own none. */
export const AGENT_CAPABILITY_PROMPT_MODULES: Readonly<
  Partial<Record<AgentCapabilityId, readonly AgentPromptModuleId[]>>
> = {
  artifacts: ["artifacts"],
  media: ["media"],
  goals: ["goals"],
  subagents: ["subagents"],
  knowledge: ["knowledge"],
  skills: ["skills"],
  secrets: ["secrets"],
  workspaceAdmin: ["admin"],
};
