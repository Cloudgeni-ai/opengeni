import { XIcon } from "lucide-react";

import { Button } from "../../../ui/button";

/** A workbench pane's close, the last control of its header (a chat's or an app's). */
export function PaneCloseButton({ onClose }: { onClose: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label="Close pane"
      title="Close"
      data-pane-close=""
      className="pointer-coarse:size-11"
      onClick={onClose}
    >
      <XIcon className="size-4" />
    </Button>
  );
}
