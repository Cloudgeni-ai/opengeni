import type { CommonAgentTrigger } from "@opengeni/contracts";
import type { ScheduledTask } from "@opengeni/react/app/types";
import type { AutomationTemplate } from "@opengeni/react/automations";
import type { Agent } from "@opengeni/sdk";

export type ScheduleFormMode =
  | {
      kind: "create";
      template?: string;
      from?: string;
      sourceSessionId?: string;
      /** Start with a trigger on this event source. */
      eventSourceId?: string;
      /** Each run is a chat with this agent (its "Starts when"). */
      agentId?: string;
      /** Start from this one of the agent's suggested triggers. */
      agentTrigger?: number;
      /** Start from this common trigger, named for the agent. */
      agentCommonTrigger?: CommonAgentTrigger["key"] | undefined;
      /** Cancel and Save go back to the agent's page (its "Starts when"). */
      returnTo?: "agent";
      /** What Add automation had when it opened this form: its note, chat choice and repositories. */
      agentTriggerStart?: AgentTriggerStart;
    }
  | { kind: "edit"; scheduleId: string };

/** Add automation's note, chat choice and chosen repositories, carried into the full form. */
export type AgentTriggerStart = {
  note?: string | undefined;
  chat?:
    | { mode: "new_session_per_run" | "reusable_session" }
    | { mode: "existing_session"; sessionId: string }
    | undefined;
  /** `owner/name`s the form's GitHub triggers start narrowed to. */
  repositories?: readonly string[] | undefined;
  /** The workspace, when Add trigger chose it. */
  runAs?: "workspace" | undefined;
};

/** The agent a new automation starts chats with, and its suggested trigger. */
export type AgentBinding =
  | { status: "none" }
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "ready"; agent: Agent; template: AutomationTemplate | undefined };

export type Source =
  | { status: "none" }
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "ready"; task: ScheduledTask };

/** A template saved in the workspace that `?template=` names. */
export type SavedTemplate =
  | { status: "none" }
  | { status: "loading" }
  | { status: "error"; error: Error }
  | { status: "ready"; template: AutomationTemplate | undefined };
