import { AnimatePresence, motion } from "motion/react";
import { argHint } from "../../commands/registry";
import type { SlashCommand } from "../../commands/types";
import type { ChatComposerMessages } from "../../composer-messages";
import { useComposerController } from "./context";

export function Help() {
  const controller = useComposerController();
  return (
    <AnimatePresence>
      {controller.helpOpen ? (
        <HelpPanel
          commands={controller.helpCommands}
          messages={controller.messages}
          onClose={() => controller.setHelpOpen(false)}
        />
      ) : null}
    </AnimatePresence>
  );
}

function HelpPanel({
  commands,
  messages,
  onClose,
}: {
  commands: readonly SlashCommand[];
  messages: ChatComposerMessages;
  onClose: () => void;
}) {
  return (
    <motion.div
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: "auto" }}
      exit={{ opacity: 0, height: 0 }}
      className="mt-2 overflow-hidden rounded-og-lg border border-og-border bg-og-surface-2"
    >
      <div className="flex items-center justify-between border-b border-og-border px-3 py-1.5">
        <span className="text-og-sm font-medium text-og-fg">{messages.commands}</span>
        <button
          type="button"
          onClick={onClose}
          className="text-og-xs text-og-fg-subtle hover:text-og-fg"
        >
          {messages.close}
        </button>
      </div>
      <ul className="py-1">
        {commands.map((command) => {
          const hint = argHint(command.args);
          return (
            <li key={command.name} className="flex items-baseline gap-2 px-3 py-1">
              <span className="font-og-mono text-og-sm text-og-accent">
                /{command.name}
                {hint ? <span className="ml-1 text-og-fg-subtle">{hint}</span> : null}
              </span>
              <span className="text-og-sm text-og-fg-muted">{command.description}</span>
              {command.danger ? (
                <span className="ml-auto rounded-og-xs bg-og-status-failed/15 px-1 text-og-xs uppercase tracking-wide text-og-status-failed">
                  {messages.danger}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </motion.div>
  );
}
