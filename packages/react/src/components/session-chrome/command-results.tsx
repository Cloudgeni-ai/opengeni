import type { SessionPendingInputPreview } from "@opengeni/sdk";
import { Trash2Icon } from "lucide-react";
import { type OpenGeniText, useOpenGeniText } from "../../messages/runtime";
import { IconAction } from "./queue-panel";

/** Matches the worker's notice for a command whose sandbox is gone. */
export function isLostWithSandboxResult(input: SessionPendingInputPreview): boolean {
  return (
    input.kind === "background_command_result" &&
    input.summary.includes("is no longer running because its sandbox was shut down or lost")
  );
}

function commandResultsSummary(t: OpenGeniText, inputs: SessionPendingInputPreview[]): string {
  return t("sessionChrome.lengthBackgroundCommandsAreNo", { length: inputs.length });
}

export function CommandResultsRow({
  inputs,
  onDismiss,
}: {
  inputs: SessionPendingInputPreview[];
  onDismiss?: ((inputId: string) => void) | undefined;
}) {
  const t = useOpenGeniText();
  return (
    <li
      className="group flex items-start gap-1.5 rounded-og-sm px-1.5 py-1 transition-colors hover:bg-[var(--_og-session-chrome-row-hover)] hover:og-raised"
      data-og-session-chrome-command-results={inputs.length}
    >
      <span className="mt-px shrink-0 rounded-og-md bg-og-status-waiting/12 px-1 py-px text-[10px] font-medium leading-4 text-og-status-waiting">
        {t("sessionChrome.commandResults")}
      </span>
      <div className="min-w-0 flex-1">
        <p className="break-words text-og-xs leading-4 text-og-fg">
          {commandResultsSummary(t, inputs)}
        </p>
      </div>
      {onDismiss ? (
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 max-sm:opacity-100">
          <IconAction
            label={t("sessionChrome.dismissIncomingCommandResults")}
            tip={t("sessionChrome.dismissAll")}
            onClick={() => {
              for (const input of inputs) onDismiss(input.id);
            }}
            danger
          >
            <Trash2Icon className="size-3" />
          </IconAction>
        </div>
      ) : null}
    </li>
  );
}
