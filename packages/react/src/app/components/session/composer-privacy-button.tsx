import { useState } from "react";

import { Button } from "../../../ui/button";
import { COMPOSER_MENU_PANEL_CLASS } from "../../../ui/composer-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../../../ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../../ui/tooltip";
import { cn } from "../../lib/utils";
import { visibilitySetupIcon } from "./new-session-setup-strip";
import { VisibilityMenuBody, visibilitySummary } from "./new-session-settings-menu";

/**
 * Who can see the chat, as the chosen setting's icon in the quiet row above
 * the composer, beside the project: a lock for Only me, people for Workspace.
 * The name is its tooltip and accessible label; the chooser lists the two
 * choices. Home and an open chat use the same button.
 */
export function ComposerPrivacyButton(props: {
  value: "private" | "workspace";
  disabled?: boolean | undefined;
  /** Why the chat can't be shared; null when it can. */
  workspaceUnavailable?: string | null | undefined;
  menuSide?: "top" | "bottom" | undefined;
  /** Read-only (an open chat the person can't change): the icon still says who can see it. */
  readOnly?: boolean | undefined;
  /** Open on mount (previews). */
  defaultOpen?: boolean | undefined;
  onChange: (value: "private" | "workspace") => void;
}) {
  const [open, setOpen] = useState(props.defaultOpen === true);
  const name = `Who can see this chat: ${visibilitySummary(props.value)}`;
  return (
    <TooltipProvider delayDuration={300}>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-composer-privacy={props.value}
                disabled={props.disabled}
                aria-label={name}
                className="size-8 shrink-0 rounded-full text-fg-muted hover:text-fg pointer-coarse:size-11 data-[state=open]:bg-surface-2 data-[state=open]:text-fg"
              >
                {visibilitySetupIcon(props.value)}
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="top">{visibilitySummary(props.value)}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent
          align="start"
          side={props.menuSide ?? "top"}
          sideOffset={8}
          collisionPadding={12}
          className={cn(COMPOSER_MENU_PANEL_CLASS, "w-56")}
        >
          <VisibilityMenuBody
            value={props.value}
            disabled={props.disabled === true}
            workspaceUnavailable={props.workspaceUnavailable ?? null}
            onChange={(value) => {
              props.onChange(value);
              setOpen(false);
            }}
          />
        </DropdownMenuContent>
      </DropdownMenu>
    </TooltipProvider>
  );
}
