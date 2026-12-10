/**
 * Composer "+" > More > Capabilities: what the agent can do in this chat, in
 * plain words, one switch per row. The common few show first; the rest are one
 * "Show all" away. Turning any switch gives the chat its own capabilities
 * (`agent.capabilities`); "Use workspace defaults" goes back to sending
 * nothing. Which apps are on stays one level up, under "+" > Connectors.
 */
import { ChevronDownIcon, LockIcon, RotateCcwIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { ConnectorAction } from "../../ui/composer-menu-action";
import { ComposerMenuHeader, ComposerMenuSwitchIndicator } from "../../ui/composer-menu";
import { MENU_SEPARATOR_CLASS } from "../../ui/menu-styles";
import {
  capabilityDescription,
  effectiveCapabilityOn,
  withCapability,
  type AgentCapabilityDraft,
  type AgentCapabilityId,
  type CapabilityAvailability,
} from "../lib/agent-capabilities";
import { cn } from "../lib/utils";

export type ComposerAgentCapabilities = {
  /** The chat sends its own capabilities instead of the workspace's defaults. */
  customized: boolean;
  /** What the chat gets: its own values when customized, else the workspace's. */
  draft: AgentCapabilityDraft;
  availability: CapabilityAvailability;
  onCustomizedChange: (customized: boolean) => void;
  onChange: (draft: AgentCapabilityDraft) => void;
  disabled?: boolean | undefined;
};

/** What each capability lets the agent do, as a short verb phrase for the composer. */
export const COMPOSER_CAPABILITY_LABELS: Record<AgentCapabilityId, string> = {
  webSearch: "Search the web",
  browser: "Use a browser and computer",
  artifacts: "Make files, documents and apps",
  media: "Make images and video",
  workspaceConnectors: "Use connected apps",
  knowledge: "Use workspace knowledge",
  humanInput: "Ask you questions",
  notifications: "Notify you",
  goals: "Keep working toward a goal",
  subagents: "Start helper agents",
  skills: "Use Skills",
  schedules: "Set up automations",
  secrets: "Use saved passwords and keys",
  workspaceFiles: "Read workspace files",
  workspaceAdmin: "Manage the workspace",
  privacyFacts: "Answer privacy questions",
};

/** Shown first: what people most often switch for one chat. */
const COMMON: readonly AgentCapabilityId[] = [
  "webSearch",
  "browser",
  "artifacts",
  "media",
  "workspaceConnectors",
  "knowledge",
];
const REST: readonly AgentCapabilityId[] = [
  "humanInput",
  "notifications",
  "goals",
  "subagents",
  "skills",
  "schedules",
  "secrets",
  "workspaceFiles",
  "workspaceAdmin",
  "privacyFacts",
];

const ROW_CLASS =
  "flex min-h-9 min-w-0 flex-1 items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-sm pointer-coarse:min-h-11";

export function ComposerCapabilitiesMenuBody(props: {
  capabilities: ComposerAgentCapabilities;
  presentation?: "menu" | "dialog" | undefined;
  leading?: ReactNode | undefined;
  /** Kept for callers; Connectors is its own "+" row. */
  connectorsSelected?: number | undefined;
  connectorsTotal?: number | undefined;
  onOpenConnectors?: (() => void) | undefined;
  /** Start with every capability listed (otherwise the common few and "Show all"). */
  defaultShowAll?: boolean | undefined;
}) {
  const { capabilities } = props;
  const { customized, draft, availability } = capabilities;
  const [showAll, setShowAll] = useState(props.defaultShowAll === true);
  const set = (id: AgentCapabilityId, value: boolean | "read" | "manage" | false) =>
    capabilities.onChange(withCapability(draft, id, value));
  const row = (id: AgentCapabilityId) => {
    const available = availability.isAvailable(id);
    const on = effectiveCapabilityOn(draft.values, id, availability);
    const label = COMPOSER_CAPABILITY_LABELS[id];
    const main = available ? (
      <ConnectorAction
        presentation={props.presentation}
        keepOpen
        checked={on}
        label={label}
        disabled={capabilities.disabled}
        className={ROW_CLASS}
        onAction={() => set(id, id === "skills" ? (on ? false : "read") : !on)}
      >
        <span className="min-w-0 flex-1 truncate text-fg" title={capabilityDescription(id)}>
          {label}
        </span>
        <ComposerMenuSwitchIndicator checked={on} />
      </ConnectorAction>
    ) : (
      // Not offered here: reachable with the arrow keys and read with its reason.
      <ConnectorAction
        presentation={props.presentation}
        readOnly
        label={`${label}, ${availability.unavailableReason(id)}`}
        className={ROW_CLASS}
        onAction={() => {}}
      >
        <span className="min-w-0 flex-1 truncate text-fg-muted">{label}</span>
        <span className="flex shrink-0 items-center gap-1 text-xs text-fg-subtle">
          <LockIcon aria-hidden className="size-3.5" />
          {availability.unavailableReason(id)}
        </span>
      </ConnectorAction>
    );
    const manage = draft.values.skills === "manage";
    return (
      <div key={id} data-capability={id}>
        <div className="flex min-w-0 items-center">{main}</div>
        {id === "skills" && on ? (
          // Skills on: one indented choice to also let the agent change them.
          <ConnectorAction
            presentation={props.presentation}
            keepOpen
            checked={manage}
            label="Also save and install Skills"
            disabled={capabilities.disabled}
            className={cn(ROW_CLASS, "pl-6 text-fg-muted")}
            onAction={() => set("skills", manage ? "read" : "manage")}
          >
            <span className="min-w-0 flex-1 truncate">Also save and install Skills</span>
            <ComposerMenuSwitchIndicator checked={manage} />
          </ConnectorAction>
        ) : null}
      </div>
    );
  };
  return (
    <>
      <ComposerMenuHeader title="Capabilities" leading={props.leading} />
      <div
        role="group"
        aria-label="Capabilities"
        className="min-h-0 shrink overflow-y-auto overscroll-contain"
      >
        {COMMON.map(row)}
        {showAll ? (
          REST.map(row)
        ) : (
          <ConnectorAction
            presentation={props.presentation}
            keepOpen
            label="Show all capabilities"
            className={cn(ROW_CLASS, "text-fg-muted")}
            onAction={() => setShowAll(true)}
          >
            <span className="flex-1">Show all</span>
            <ChevronDownIcon aria-hidden className="size-4 text-fg-subtle" />
          </ConnectorAction>
        )}
      </div>
      {customized ? (
        <>
          <div aria-hidden className={MENU_SEPARATOR_CLASS} />
          <ConnectorAction
            presentation={props.presentation}
            keepOpen
            label="Use workspace defaults"
            disabled={capabilities.disabled}
            className={cn(ROW_CLASS, "flex-none text-fg-muted")}
            onAction={() => capabilities.onCustomizedChange(false)}
          >
            <RotateCcwIcon aria-hidden className="size-4 text-fg-muted" />
            Use workspace defaults
          </ConnectorAction>
        </>
      ) : null}
    </>
  );
}
