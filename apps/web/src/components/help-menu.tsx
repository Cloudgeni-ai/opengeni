import {
  BookOpenIcon,
  CircleHelpIcon,
  ExternalLinkIcon,
  KeyboardIcon,
  MailIcon,
  MessageSquareIcon,
} from "lucide-react";

import { useShortcutSheet } from "@opengeni/react/app/lib/actions/actions-provider";
import {
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@opengeni/react/ui/dropdown-menu";
import { currentPhoneAppPlatform } from "@opengeni/react/app/lib/open-in-app";
import { documentationLinkFromClientConfig } from "@/lib/documentation-link";
import type { ClientConfig } from "@opengeni/react/app/types";

export type HelpMenuProps = {
  documentationUrl: ClientConfig["documentationUrl"];
  /** Operator support address; adds a "Contact support" mailto entry when set. */
  supportEmail?: ClientConfig["supportEmail"];
  /** Opens the feedback dialog; omit when the person can't send feedback. */
  onSendFeedback?: (() => void) | undefined;
};

/**
 * The account menu's "Help & feedback" row and its submenu: Documentation (when
 * the deployment publishes a link, see documentationLinkFromClientConfig),
 * Keyboard shortcuts (where the page has them, and not on phones), Contact
 * support (when the deployment configures a support address) and Send feedback
 * (when the person may send it). It renders nothing when none
 * applies. Both account menus import it statically, so opening a menu never
 * waits on or fails with a separately fetched chunk.
 */
export function HelpMenu({ documentationUrl, supportEmail, onSendFeedback }: HelpMenuProps) {
  const href = documentationLinkFromClientConfig({ documentationUrl });
  const shortcutSheet = useShortcutSheet();
  const shortcuts = currentPhoneAppPlatform() ? null : shortcutSheet;
  if (!href && !supportEmail && !onSendFeedback && !shortcuts) return null;
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <CircleHelpIcon />
        Help &amp; feedback
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-60">
        {href ? (
          <DropdownMenuItem asChild>
            <a href={href} target="_blank" rel="noopener noreferrer">
              <BookOpenIcon />
              Documentation
              <ExternalLinkIcon className="ml-auto size-3.5 text-fg-muted" aria-hidden="true" />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          </DropdownMenuItem>
        ) : null}
        {shortcuts ? (
          <DropdownMenuItem onSelect={shortcuts.open}>
            <KeyboardIcon />
            Keyboard shortcuts
            {shortcuts.label ? (
              <DropdownMenuShortcut>{shortcuts.label}</DropdownMenuShortcut>
            ) : null}
          </DropdownMenuItem>
        ) : null}
        {supportEmail ? (
          <DropdownMenuItem asChild>
            <a href={`mailto:${supportEmail}`}>
              <MailIcon />
              Contact support
            </a>
          </DropdownMenuItem>
        ) : null}
        {onSendFeedback ? (
          <DropdownMenuItem onSelect={onSendFeedback}>
            <MessageSquareIcon />
            Send feedback
          </DropdownMenuItem>
        ) : null}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}
