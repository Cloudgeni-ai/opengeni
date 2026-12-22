import { ChevronDownIcon, PlugIcon } from "lucide-react";
import { Suspense, useCallback, useRef, useState } from "react";
import type { FirstPartyMcpToolName } from "@opengeni/contracts";
import {
  ModelPolicyPicker,
  type ModelPolicyPickerGroupPresentation,
  type ModelPolicyPickerProps,
} from "../../components/model-policy-picker";
import { ModelPolicyPickerMenu } from "../../components/model-policy-picker-menu";

import { Button } from "../../ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../../ui/dropdown-menu";
import { useActionShortcut } from "../lib/actions/actions-provider";
import {
  CHOOSE_MODEL_ACTION_ID,
  useAnnounceComposerModelPicker,
} from "../lib/actions/composer-model-picker";
import type { McpServerOption } from "../lib/session-tools";
import { capabilityGroupSelection, sessionCapabilityGroupsFor } from "../lib/session-capabilities";
import { useUiEventTarget } from "../lib/ui-events";
import { cn } from "../lib/utils";
import { openGeniGroupPresentation } from "./billing-class-mark";

export {
  PickerAnimatedPage,
  PickerBackHeader,
  PickerNavRow,
} from "../../components/model-policy-picker";
export type { ModelPolicyPickerProps as ModelPickerProps } from "../../components/model-policy-picker";
export type { PickerModelRow } from "../../model-policy";

function firstPartyGroupPresentation(
  presentation: ModelPolicyPickerGroupPresentation | undefined,
): ModelPolicyPickerGroupPresentation {
  return {
    ...presentation,
    opengeni_credits: {
      ...openGeniGroupPresentation.opengeni_credits,
      ...presentation?.opengeni_credits,
      label:
        presentation?.opengeni_credits?.label ?? openGeniGroupPresentation.opengeni_credits?.label,
      icon:
        presentation?.opengeni_credits?.icon === undefined
          ? openGeniGroupPresentation.opengeni_credits?.icon
          : presentation.opengeni_credits.icon,
    },
  };
}

export function ModelPicker(
  props: ModelPolicyPickerProps & {
    /** The chat composer's picker: the "Choose model" key (⌃⇧M) opens and closes it. */
    composer?: boolean | undefined;
  },
) {
  const { composer, ...rest } = props;
  if (composer) return <ComposerModelPicker {...rest} />;
  return (
    <ModelPolicyPicker
      {...rest}
      groupPresentation={firstPartyGroupPresentation(rest.groupPresentation)}
    />
  );
}

/**
 * The model picker of the chat on screen (or of a new chat). It offers the
 * "Choose model" action while it can open; that key puts focus in the menu,
 * pressing it again closes the menu, and focus goes back to where it was (the
 * composer, so typing carries on).
 */
function ComposerModelPicker(props: ModelPolicyPickerProps) {
  const uiEvents = useUiEventTarget("document");
  const shortcut = useActionShortcut(CHOOSE_MODEL_ACTION_ID);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(props.defaultOpen ?? false);
  const open = props.open ?? uncontrolledOpen;
  const returnFocus = useRef<HTMLElement | null>(null);
  const latest = useRef({ open, props });
  latest.current = { open, props };
  const setOpen = useCallback((next: boolean) => {
    const current = latest.current.props;
    if (current.open === undefined) setUncontrolledOpen(next);
    current.onOpenChange?.(next);
  }, []);
  const toggle = useCallback(() => {
    if (latest.current.open) {
      setOpen(false);
      return;
    }
    const focused = document.activeElement;
    returnFocus.current =
      focused instanceof HTMLElement && focused !== document.body ? focused : null;
    setOpen(true);
  }, [setOpen]);
  useAnnounceComposerModelPicker(uiEvents, props.disabled || props.loading ? null : toggle);
  return (
    <ModelPolicyPicker
      {...props}
      groupPresentation={firstPartyGroupPresentation(props.groupPresentation)}
      open={open}
      onOpenChange={(next) => {
        // Opened from its own trigger: closing goes back to the trigger.
        if (next) returnFocus.current = null;
        setOpen(next);
      }}
      keyShortcut={shortcut}
      returnFocusRef={returnFocus}
    />
  );
}

export function ModelPickerMenu(props: ModelPolicyPickerProps) {
  return (
    <ModelPolicyPickerMenu
      {...props}
      groupPresentation={firstPartyGroupPresentation(props.groupPresentation)}
    />
  );
}

function pillClass(active: boolean, className?: string): string {
  return cn(
    "h-8 max-w-[12rem] gap-1.5 rounded-full border px-2.5 text-xs",
    active
      ? "border-og-accent/35 bg-og-accent/10 text-og-fg"
      : "border-transparent text-og-fg-muted hover:border-og-border hover:bg-og-surface-2 hover:text-og-fg",
    className,
  );
}

export type SessionToolSelection = {
  mcpServerIds: Set<string>;
  firstPartyToolIds: Set<FirstPartyMcpToolName>;
};

export function visibleSessionToolSelection(
  selection: SessionToolSelection,
  servers: ReadonlyArray<Pick<McpServerOption, "id">>,
  firstPartyTools: ReadonlyArray<Pick<{ id: FirstPartyMcpToolName }, "id">>,
): SessionToolSelection {
  const visibleMcpIds = new Set(servers.map((server) => server.id));
  const visibleFirstPartyIds = new Set(firstPartyTools.map((tool) => tool.id));
  return {
    mcpServerIds: new Set([...selection.mcpServerIds].filter((id) => visibleMcpIds.has(id))),
    firstPartyToolIds: new Set(
      [...selection.firstPartyToolIds].filter((id) => visibleFirstPartyIds.has(id)),
    ),
  };
}

import type { SessionConnectorsMenuProps } from "./session-connectors-menu-body";
import {
  COMPOSER_MENU_PANEL_CLASS,
  ComposerMenuHeader,
  ComposerMenuRowsSkeleton,
  lazyComposerPanel,
} from "../../ui/composer-menu";
import { MENU_SEPARATOR_CLASS } from "../../ui/menu-styles";
import { isComposerConnector } from "../lib/session-tools";

const loadSessionConnectorsMenu = () => import("./session-connectors-menu-body");

const LazySessionConnectorsMenuBody = lazyComposerPanel(() =>
  loadSessionConnectorsMenu().then((module) => module.SessionConnectorsMenuBody),
);

/** Secondary connector/account controls load only when their menu is opened. */
export function SessionToolsMenuBody(props: SessionConnectorsMenuProps) {
  // Same header, one row per known connector and the same number of actions
  // below, so the menu keeps its size. A list of 16 already fills the tallest
  // menu. The actions themselves load with the list: importing them here moves
  // shared code into the first load of a chat.
  const rows = Math.min(16, Math.max(1, props.servers.filter(isComposerConnector).length));
  const actions = (props.customizing ? 1 : 0) + (props.onManage ? 1 : 0);
  return (
    <Suspense
      fallback={
        <>
          <ComposerMenuHeader title="Connectors" leading={props.leading} />
          <div className="min-h-0 shrink overflow-hidden">
            <ComposerMenuRowsSkeleton rows={rows} size="connector" label="Loading connectors" />
          </div>
          {actions ? <div aria-hidden className={MENU_SEPARATOR_CLASS} /> : null}
          {Array.from({ length: actions }, (_, index) => (
            <div
              key={index}
              aria-hidden
              className="flex h-8 shrink-0 items-center gap-2.5 px-2.5 pointer-coarse:h-11"
            >
              <span className="size-4 animate-og-skeleton rounded-og-md bg-og-surface-2" />
              <span className="h-2.5 w-2/5 animate-og-skeleton rounded-og-md bg-og-surface-2" />
            </div>
          ))}
        </>
      }
    >
      <LazySessionConnectorsMenuBody {...props} />
    </Suspense>
  );
}

export const SESSION_TOOLS_PANEL_CLASS = COMPOSER_MENU_PANEL_CLASS;

export function sessionToolSelectionSummary(props: {
  servers: McpServerOption[];
  firstPartyTools: ReadonlyArray<{ id: FirstPartyMcpToolName; name: string }>;
  selection: SessionToolSelection;
}) {
  const visibleSelection = visibleSessionToolSelection(
    props.selection,
    props.servers,
    props.firstPartyTools,
  );
  const total = props.servers.length + props.firstPartyTools.length;
  const selected = visibleSelection.mcpServerIds.size + visibleSelection.firstPartyToolIds.size;
  const groups = sessionCapabilityGroupsFor(props.firstPartyTools);
  const selectedGroups = groups.filter(
    (group) => capabilityGroupSelection(group, visibleSelection.firstPartyToolIds) !== "none",
  ).length;
  const selectedCapabilities = visibleSelection.mcpServerIds.size + selectedGroups;
  return {
    total,
    selected,
    selectedCapabilities,
    label: selected === total ? "All" : String(selectedCapabilities),
  };
}

export function SessionToolPicker(props: {
  servers: McpServerOption[];
  firstPartyTools: ReadonlyArray<{ id: FirstPartyMcpToolName; name: string }>;
  selection: SessionToolSelection;
  disabled?: boolean | undefined;
  saving?: boolean | undefined;
  customizing?: boolean | undefined;
  onCustomizingChange?: ((customizing: boolean) => void) | undefined;
  /** Prefer `bottom` on home/new-chat; `top` when composer is docked at bottom. */
  menuSide?: "top" | "bottom" | undefined;
  /** Extra classes on the bar trigger (e.g. `max-sm:hidden` when opened from +). */
  triggerClassName?: string | undefined;
  onChange: (selection: SessionToolSelection) => void;
}) {
  const { total, selected, label } = sessionToolSelectionSummary(props);
  const menuSide = props.menuSide ?? "bottom";
  if (total === 0) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={props.disabled}
          aria-label={props.saving ? "Saving tools" : "Session tools"}
          className={cn(pillClass(selected > 0, props.triggerClassName), "session-tools-trigger")}
        >
          <PlugIcon className="size-3.5" />
          <span className="session-tools-label truncate @max-[14rem]/model-controls:hidden">
            {props.saving ? "Saving tools" : `Tools · ${label}`}
          </span>
          <ChevronDownIcon className="session-tools-chevron size-3 shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side={menuSide}
        sideOffset={8}
        collisionPadding={12}
        className={SESSION_TOOLS_PANEL_CLASS}
      >
        <SessionToolsMenuBody
          servers={props.servers}
          firstPartyTools={props.firstPartyTools}
          selection={props.selection}
          customizing={props.customizing}
          onCustomizingChange={props.onCustomizingChange}
          onChange={props.onChange}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
