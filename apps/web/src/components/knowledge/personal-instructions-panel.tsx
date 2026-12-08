import { HistoryIcon, PencilIcon } from "lucide-react";

import { Button } from "@opengeni/react/ui/button";
import { InlineHelp } from "@opengeni/react/ui/inline-help";
import { Notice } from "@opengeni/react/ui/notice";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { Section } from "@opengeni/react/ui/section";
import { SegmentedControl } from "@opengeni/react/ui/segmented-control";
import { Skeleton } from "@opengeni/react/ui/skeleton";

import { PersonalInstructionReceiptCard } from "@opengeni/react/app/components/session/personal-instruction-receipt";

import { Markdown } from "./knowledge-markdown";

/** An agent suggestion waiting under Review first, as its added and removed text. */
export interface PersonalInstructionSuggestion {
  id: string;
  added: string;
  removed?: string | undefined;
}

const NO_SUGGESTIONS: readonly PersonalInstructionSuggestion[] = [];

/* ----------------------------------------------------------------------------
   Instructions > Personal: the signed-in person's own instructions, read as
   they are, with Edit and History. Only they can read them; they are added to
   their chats and the workers those chats start, after the workspace's.
   -------------------------------------------------------------------------- */

export interface PersonalInstructionsPanelProps {
  loading: boolean;
  error: string | null;
  content: string;
  changedAt: string | null;
  /** Injected clock for previews and tests. */
  now?: Date | undefined;
  timeZone?: string | undefined;
  onEdit: () => void;
  onOpenHistory: () => void;
  onRetry: () => void;
  suggestions?: readonly PersonalInstructionSuggestion[] | undefined;
  busySuggestion?: { id: string; action: "apply" | "dismiss" } | null | undefined;
  onDecide?: ((id: string, decision: "apply" | "dismiss") => void) | undefined;
}

export type InstructionsScope = "workspace" | "personal";

const SCOPE_OPTIONS = [
  { value: "workspace", label: "Workspace" },
  { value: "personal", label: "Personal" },
] as const;

/** Workspace or Personal instructions, at the top of the Instructions tab. */
export function InstructionsScopeSwitch({
  value,
  onValueChange,
}: {
  value: InstructionsScope;
  onValueChange: (value: InstructionsScope) => void;
}) {
  return (
    <SegmentedControl
      aria-label="Whose instructions"
      size="sm"
      options={SCOPE_OPTIONS}
      value={value}
      onValueChange={onValueChange}
      className="self-start"
    />
  );
}

export function PersonalInstructionsPanel({
  loading,
  error,
  content,
  changedAt,
  now,
  timeZone,
  onEdit,
  onOpenHistory,
  onRetry,
  suggestions = NO_SUGGESTIONS,
  busySuggestion = null,
  onDecide,
}: PersonalInstructionsPanelProps) {
  const written = content.trim().length > 0;
  const unreadable = Boolean(error) && !written;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {suggestions.map((suggestion) => (
        <PersonalInstructionReceiptCard
          key={suggestion.id}
          state="pending"
          added={suggestion.added}
          removed={suggestion.removed}
          canAct={Boolean(onDecide)}
          busy={busySuggestion?.id === suggestion.id ? busySuggestion.action : null}
          onApply={() => onDecide?.(suggestion.id, "apply")}
          onDismiss={() => onDecide?.(suggestion.id, "dismiss")}
        />
      ))}
      <Section
        variant="group"
        title="Your instructions"
        description={
          changedAt ? (
            <>
              Changed{" "}
              <RelativeTime
                date={changedAt}
                inSentence
                {...(now ? { now } : {})}
                {...(timeZone ? { timeZone } : {})}
              />
            </>
          ) : undefined
        }
        action={
          loading || unreadable ? null : (
            <div className="flex items-center gap-2">
              {changedAt ? (
                <RowButton onClick={onOpenHistory}>
                  <HistoryIcon aria-hidden="true" />
                  History
                </RowButton>
              ) : null}
              <Button
                type="button"
                size="sm"
                onClick={onEdit}
                className="rounded-[10px] pointer-coarse:h-11"
              >
                <PencilIcon aria-hidden="true" />
                {written ? "Edit" : "Write instructions"}
              </Button>
            </div>
          )
        }
      >
        <div className="py-4">
          {loading ? (
            <div
              role="status"
              aria-label="Loading your instructions"
              className="flex flex-col gap-2"
            >
              <Skeleton className="h-3.5 w-3/5" />
              <Skeleton className="h-3.5 w-2/5" />
            </div>
          ) : unreadable ? (
            <Notice
              tone="failed"
              title="Couldn't load your instructions"
              action={
                <Button type="button" size="sm" variant="outline" onClick={onRetry}>
                  Try again
                </Button>
              }
              actionLayout="responsive"
            >
              {error}
            </Notice>
          ) : written ? (
            <Markdown text={content} />
          ) : (
            <p className="text-sm leading-6 text-fg-muted">
              Nothing yet. Tell the agent how you like to work, like “keep replies short”, and it
              adds it here.
            </p>
          )}
        </div>
      </Section>
      <InlineHelp>
        Only you can see this page. People you share a chat with can see these there. Workspace
        instructions win if they conflict.
      </InlineHelp>
    </div>
  );
}
