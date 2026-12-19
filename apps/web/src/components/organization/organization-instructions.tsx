import { OpenGeniApiError, type OrganizationInstructionPolicy } from "@opengeni/sdk";
import { PencilIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Field, TextArea } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { RowButton } from "@opengeni/react/ui/page-actions";
import { RelativeTime } from "@opengeni/react/ui/relative-time";
import { Section } from "@opengeni/react/ui/section";
import { Skeleton } from "@opengeni/react/ui/skeleton";
import { apiErrorDetails, userErrorTextWithoutReference } from "@opengeni/react/ui/api-error";

import { Markdown } from "../knowledge/knowledge-markdown";

/* ----------------------------------------------------------------------------
   Organization settings > General > Instructions: one text every agent in
   every workspace of the organization follows, before each workspace's own
   instructions. Owners and admins edit it here; agents cannot change it.
   -------------------------------------------------------------------------- */

const utf8 = new TextEncoder();

export function utf8Bytes(text: string): number {
  return utf8.encode(text).byteLength;
}

export function OrganizationInstructionsSection({ organizationId }: { organizationId: string }) {
  const { client } = useAppContext();
  const [policy, setPolicy] = useState<OrganizationInstructionPolicy | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [editing, setEditing] = useState(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      setPolicy(await client.getOrganizationInstructionPolicy(organizationId));
    } catch (reason) {
      setError(reason);
    }
  }, [client, organizationId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Only owners and admins can read them; everyone else sees no section.
  if (error instanceof OpenGeniApiError && (error.status === 403 || error.status === 404)) {
    return null;
  }

  return (
    <Section
      title="Instructions"
      description="Every agent in every workspace of this organization follows these, before each workspace's own instructions. New messages use a change; agents can't edit them."
      action={
        policy ? (
          <RowButton aria-label="Edit organization instructions" onClick={() => setEditing(true)}>
            <PencilIcon aria-hidden="true" />
            {policy.content ? "Edit" : "Write"}
          </RowButton>
        ) : null
      }
    >
      {error && !policy ? (
        <ErrorMessage
          variant="inline"
          title="Couldn't load the organization instructions."
          action={<RowButton onClick={() => void load()}>Try again</RowButton>}
          {...apiErrorDetails(error)}
        >
          {userErrorTextWithoutReference(error)}
        </ErrorMessage>
      ) : !policy ? (
        <Skeleton className="h-16 w-full" />
      ) : policy.content ? (
        <div className="flex flex-col gap-2">
          <Markdown text={policy.content} />
          {policy.activatedAt ? (
            <p className="text-xs text-fg-muted">
              Changed <RelativeTime date={policy.activatedAt} inSentence />
            </p>
          ) : null}
        </div>
      ) : (
        <p className="text-sm text-fg-muted">
          No organization instructions. Write rules here that every agent should follow, such as
          your development or security guidelines.
        </p>
      )}
      {policy ? (
        <EditOrganizationInstructionsDialog
          open={editing}
          onOpenChange={setEditing}
          policy={policy}
          onSave={async (content) => {
            try {
              setPolicy(
                await client.saveOrganizationInstructionPolicy(organizationId, {
                  content,
                  expectedActivationVersion: policy.activationVersion,
                }),
              );
            } catch (reason) {
              if (reason instanceof OpenGeniApiError && reason.status === 409) {
                void load();
                throw new Error(
                  "Someone changed the organization instructions since you opened them. Close this, review the current text and edit again.",
                  { cause: reason },
                );
              }
              throw reason;
            }
          }}
        />
      ) : null}
    </Section>
  );
}

function EditOrganizationInstructionsDialog({
  open,
  onOpenChange,
  policy,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  policy: OrganizationInstructionPolicy;
  onSave: (content: string) => Promise<void>;
}) {
  const [value, setValue] = useState(policy.content);
  useEffect(() => {
    if (open) setValue(policy.content);
  }, [open, policy.content]);
  const bytes = utf8Bytes(value);
  const tooLong = bytes > policy.maxContentUtf8Bytes;
  const unchanged = value.trim() === policy.content.trim();
  // Saving empty text clears the instructions.
  const clearing = !value.trim();
  const limit = policy.maxContentUtf8Bytes.toLocaleString("en-US");
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={policy.content ? "Edit organization instructions" : "Write organization instructions"}
      description="Added to every chat and automation in every workspace of the organization. The old version stays in history."
      submitLabel={clearing ? "Clear instructions" : "Save instructions"}
      pendingLabel="Saving…"
      submitDisabled={unchanged || tooLong}
      onSubmit={async () => {
        await onSave(value);
        return true;
      }}
      onSubmitted={() => {
        toast(
          clearing
            ? "Cleared the organization instructions."
            : "Saved the organization instructions. New messages use them.",
        );
        onOpenChange(false);
      }}
    >
      <Field
        label="Instructions"
        hint="Markdown. Keep each rule short; put long procedures in a Skill."
        error={tooLong ? `Keep organization instructions under ${limit} bytes.` : undefined}
        aside={`${bytes.toLocaleString("en-US")} / ${limit} bytes`}
      >
        <TextArea
          mono
          rows={16}
          value={value}
          placeholder="For example: Never commit secrets. Every pull request needs a passing security scan."
          onChange={(event) => setValue(event.target.value)}
        />
      </Field>
    </FormDialog>
  );
}
