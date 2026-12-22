import { ArrowUpRightIcon, PlugIcon, RotateCcwIcon } from "lucide-react";
import { ConnectorAction } from "../../ui/composer-menu-action";
import { MENU_SEPARATOR_CLASS } from "../../ui/menu-styles";
import type { SessionConnectorsMenuProps } from "./session-connectors-menu-body";

/**
 * The actions below the connector list. Kept apart from the lazily loaded list
 * so they are there from the first frame and the menu opens at its final size.
 */
export function ConnectorsMenuFooter(
  props: Pick<
    SessionConnectorsMenuProps,
    "presentation" | "customizing" | "onCustomizingChange" | "onManage"
  >,
) {
  const customizing = props.customizing === true;
  if (!customizing && !props.onManage) return null;
  return (
    <>
      <div aria-hidden className={MENU_SEPARATOR_CLASS} />
      {customizing ? (
        <ConnectorAction
          presentation={props.presentation}
          keepOpen
          label="Use workspace defaults"
          className="flex min-h-8 items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-sm text-og-fg-muted pointer-coarse:min-h-11"
          onAction={() => props.onCustomizingChange?.(false)}
        >
          <RotateCcwIcon aria-hidden className="size-4 text-og-fg-muted" />
          Use workspace defaults
        </ConnectorAction>
      ) : null}
      {props.onManage ? (
        <ConnectorAction
          presentation={props.presentation}
          label="Manage connectors"
          className="flex min-h-8 items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-sm text-og-fg-muted pointer-coarse:min-h-11"
          onAction={props.onManage}
        >
          <PlugIcon aria-hidden className="size-4 text-og-fg-muted" />
          <span className="flex-1">Manage connectors</span>
          <ArrowUpRightIcon aria-hidden className="size-4 text-og-fg-subtle" />
        </ConnectorAction>
      ) : null}
    </>
  );
}
