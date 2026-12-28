import type { PersonalInstructionHistory, PersonalInstructions } from "@opengeni/sdk";
import { OpenGeniApiError } from "@opengeni/sdk/browser";
import {
  PERSONAL_INSTRUCTIONS_MAX_CHARS,
  personalInstructionChangeText,
} from "@opengeni/contracts";
import { HistoryIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { DetailPage, DetailPageBody, DetailPageHeader } from "@opengeni/react/ui/detail-page";
import { DetailSection } from "@opengeni/react/ui/detail-sheet";
import { Field, TextArea } from "@opengeni/react/ui/field";
import { FormPage } from "@opengeni/react/ui/form-dialog";
import { LogoTile } from "@opengeni/react/ui/logo-tile";
import { RevisionHistory, type Revision } from "@opengeni/react/ui/revision-history";
import { useAppContext } from "@opengeni/react/app/app-context";

import { errorText } from "./knowledge-data";
import { PersonalInstructionsPanel } from "./personal-instructions-panel";

/* ----------------------------------------------------------------------------
   Instructions > Personal: data, the tab body, and its Edit and History
   pages. Every call reads or writes the signed-in person's own text.
   -------------------------------------------------------------------------- */

export interface PersonalInstructionsState {
  loading: boolean;
  error: string | null;
  value: PersonalInstructions | null;
  reload: () => void;
  /** Saves the complete text against the version last read. */
  save: (content: string) => Promise<void>;
  /** Applies or dismisses an agent suggestion, then reloads. */
  decide: (revisionId: string, decision: "apply" | "dismiss") => Promise<void>;
}

export function usePersonalInstructions(
  workspaceId: string,
  enabled = true,
): PersonalInstructionsState {
  const { client } = useAppContext();
  const [value, setValue] = useState<PersonalInstructions | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    setLoading(true);
    setError(null);
    void client
      .getPersonalInstructions(workspaceId)
      .then((next) => {
        if (current) setValue(next);
      })
      .catch((reason: unknown) => {
        if (current) setError(errorText(reason));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [client, workspaceId, enabled, retry]);
  const save = useCallback(
    async (content: string) => {
      let next: PersonalInstructions;
      try {
        next = await client.savePersonalInstructions(workspaceId, {
          content,
          expectedVersion: value?.version ?? 0,
        });
      } catch (reason) {
        if (!(reason instanceof OpenGeniApiError && reason.status === 409)) throw reason;
        // Load the latest version; the draft stays, so saving again replaces it.
        setRetry((count) => count + 1);
        throw new Error("Your instructions changed elsewhere. We loaded the latest; save again.", {
          cause: reason,
        });
      }
      setValue(next);
    },
    [client, workspaceId, value?.version],
  );
  const decide = useCallback(
    async (revisionId: string, decision: "apply" | "dismiss") => {
      try {
        await client.decidePersonalInstructionChange(workspaceId, revisionId, decision);
      } finally {
        setRetry((count) => count + 1);
      }
    },
    [client, workspaceId],
  );
  return {
    loading: loading && !value,
    error,
    value,
    reload: () => setRetry((count) => count + 1),
    save,
    decide,
  };
}

export function PersonalInstructionsTabBody({
  state,
  onEdit,
  onOpenHistory,
}: {
  state: PersonalInstructionsState;
  onEdit: () => void;
  onOpenHistory: () => void;
}) {
  const [busy, setBusy] = useState<{ id: string; action: "apply" | "dismiss" } | null>(null);
  const current = state.value?.content ?? "";
  const suggestions = useMemo(
    () =>
      (state.value?.pending ?? []).map((revision) => {
        const text = personalInstructionChangeText(current, revision.content);
        return {
          id: revision.id,
          added: text.added || (text.removed ? "" : revision.content),
          removed: text.removed || undefined,
        };
      }),
    [state.value?.pending, current],
  );
  return (
    <PersonalInstructionsPanel
      suggestions={suggestions}
      busySuggestion={busy}
      onDecide={(id, action) => {
        setBusy({ id, action });
        void state
          .decide(id, action)
          .catch((reason: unknown) =>
            toast.error("Couldn't update the suggestion", { description: errorText(reason) }),
          )
          .finally(() => setBusy(null));
      }}
      loading={state.loading}
      error={state.error}
      content={state.value?.content ?? ""}
      changedAt={state.value?.changedAt ?? null}
      onEdit={onEdit}
      onOpenHistory={onOpenHistory}
      onRetry={state.reload}
    />
  );
}

export function PersonalInstructionsEditPage({
  state,
  onClose,
}: {
  state: PersonalInstructionsState;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const current = state.value?.content ?? "";
  useEffect(() => {
    if (!state.loading && state.value && draft === null) setDraft(current);
  }, [state.loading, state.value, current, draft]);
  const value = draft ?? "";
  const tooLong = value.length > PERSONAL_INSTRUCTIONS_MAX_CHARS;
  const limit = PERSONAL_INSTRUCTIONS_MAX_CHARS.toLocaleString("en-US");
  const unchanged = value.trim() === current.trim();
  return (
    <FormPage
      title={current.trim() ? "Edit your instructions" : "Write your instructions"}
      back={{ label: "Instructions", onClick: onClose }}
      submitLabel="Save"
      pendingLabel="Saving…"
      loading={draft === null}
      loadingFields={1}
      submitDisabled={unchanged || tooLong}
      className={unchanged ? "[&>form>footer]:hidden" : undefined}
      onCancel={onClose}
      onSubmitted={() => {
        toast("Saved. New messages use them.");
        onClose();
      }}
      onSubmit={async () => {
        try {
          await state.save(value);
        } catch (reason) {
          throw new Error(errorText(reason), { cause: reason });
        }
        return true;
      }}
    >
      <Field
        label="Your instructions"
        hint="Short lines work best."
        error={tooLong ? `Keep them under ${limit} characters.` : undefined}
        aside={`${value.length.toLocaleString("en-US")} / ${limit}`}
      >
        <TextArea
          rows={10}
          value={value}
          placeholder="For example: Keep replies short. Don't give time estimates."
          onChange={(event) => setDraft(event.target.value)}
        />
      </Field>
    </FormPage>
  );
}

function historySummary(revision: PersonalInstructionHistory["revisions"][number]): string {
  if (revision.source === "undo")
    return revision.undoneByAgent ? "An agent undid a change" : "Undid a change";
  if (revision.content === "") return "Cleared your instructions";
  if (revision.baseRevisionId === null) return "Created your instructions";
  return revision.source === "agent" ? "Added from a chat" : "Edited your instructions";
}

/**
 * The versions that were current, newest first (the first is current).
 * Suggestions that were never applied are not versions.
 */
export function personalInstructionRevisions(history: PersonalInstructionHistory): Revision[] {
  return history.revisions
    .filter((revision) => revision.status === "applied")
    .map((revision) => ({
      id: revision.id,
      // An agent's change was applied by its Automatic mode, or undone by an agent for the person.
      author: revision.source === "agent" || revision.undoneByAgent ? "Opengeni" : "You",
      createdAt: revision.decidedAt ?? revision.createdAt,
      summary: historySummary(revision),
      content: revision.content,
    }));
}

export function PersonalInstructionsHistoryPage({
  workspaceId,
  state,
  onClose,
}: {
  workspaceId: string;
  state: PersonalInstructionsState;
  onClose: () => void;
}) {
  const { client } = useAppContext();
  const [history, setHistory] = useState<PersonalInstructionHistory | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    setError(null);
    void client
      .listPersonalInstructionHistory(workspaceId)
      .then((value) => {
        if (current) setHistory(value);
      })
      .catch((reason: unknown) => {
        if (current) setError(errorText(reason));
      });
    return () => {
      current = false;
    };
  }, [client, workspaceId, retry]);
  const revisions = useMemo(
    () => (history ? personalInstructionRevisions(history) : []),
    [history],
  );
  return (
    <DetailPage back={{ label: "Instructions", onClick: onClose }}>
      <DetailPageHeader
        leading={<LogoTile icon={<HistoryIcon />} />}
        title="Your instructions history"
        meta={[
          history ? `${revisions.length} ${revisions.length === 1 ? "version" : "versions"}` : null,
        ]}
      />
      <DetailPageBody>
        <DetailSection description="Restoring saves that version again as the newest one.">
          <RevisionHistory
            revisions={revisions}
            loading={!history && !error}
            error={
              error && !history
                ? {
                    message: "Couldn't load the history",
                    detail: error,
                    onRetry: () => setRetry((value) => value + 1),
                  }
                : undefined
            }
            label="Your instructions history"
            onRestore={async (revision) => {
              try {
                await state.save(revision.content);
                toast("Restored that version. New messages use it.");
              } catch (reason) {
                toast.error("Couldn't restore that version", { description: errorText(reason) });
              } finally {
                setRetry((value) => value + 1);
              }
            }}
          />
        </DetailSection>
      </DetailPageBody>
    </DetailPage>
  );
}
