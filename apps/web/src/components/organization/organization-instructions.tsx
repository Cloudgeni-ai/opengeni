import { OpenGeniApiError, type OrganizationInstructionPolicy } from "@opengeni/sdk";
import { PencilIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { useAppContext } from "@opengeni/react/app/app-context";
import { Button } from "@opengeni/react/ui/button";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Field, TextArea } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { Notice } from "@opengeni/react/ui/notice";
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
        policy && policy.changesEnabled !== false ? (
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
      {policy?.changesEnabled === false ? (
        <p className="mt-2 text-xs text-fg-muted">
          Changing organization instructions isn't available on this deployment yet.
        </p>
      ) : null}
      {policy ? (
        <EditOrganizationInstructionsDialog
          open={editing}
          onOpenChange={setEditing}
          policy={policy}
          onSave={async (content, expectedActivationVersion) => {
            try {
              setPolicy(
                await client.saveOrganizationInstructionPolicy(organizationId, {
                  content,
                  expectedActivationVersion,
                }),
              );
            } catch (reason) {
              // Only a concurrent save is a conflict to compare; a closed
              // rollout gate (ORGANIZATION_INSTRUCTIONS_NOT_ENABLED) also
              // answers 409 and must reach the form as its own error.
              if (
                reason instanceof OpenGeniApiError &&
                reason.code === "ORGANIZATION_INSTRUCTION_POLICY_CONFLICT"
              ) {
                // Refresh the current text; the dialog keeps the draft and
                // shows what changed before the person saves again.
                void load();
                throw new Error(
                  "Someone changed the organization instructions since you opened them. Your text is kept: review their version below before you save again.",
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

/** The text the person started editing from: their draft saves against it. */
type EditBase = { content: string; activationVersion: number };

function EditOrganizationInstructionsDialog({
  open,
  onOpenChange,
  policy,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  policy: OrganizationInstructionPolicy;
  onSave: (content: string, expectedActivationVersion: number) => Promise<void>;
}) {
  const [value, setValue] = useState(policy.content);
  const [base, setBase] = useState<EditBase>({
    content: policy.content,
    activationVersion: policy.activationVersion,
  });
  // The draft and its base are taken once, when the dialog opens. A refresh of
  // the policy while it is open (after a save conflict) never replaces them.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && !wasOpen.current) {
      setValue(policy.content);
      setBase({ content: policy.content, activationVersion: policy.activationVersion });
    }
    wasOpen.current = open;
  }, [open, policy.content, policy.activationVersion]);
  // Someone else saved since this draft's base: show their text and let the
  // person decide before anything saves over it.
  const conflict = base.activationVersion !== policy.activationVersion;
  const bytes = utf8Bytes(value);
  const tooLong = bytes > policy.maxContentUtf8Bytes;
  const unchanged = value.trim() === base.content.trim();
  // Saving empty text clears the instructions.
  const clearing = !value.trim();
  const limit = policy.maxContentUtf8Bytes.toLocaleString("en-US");
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={base.content ? "Edit organization instructions" : "Write organization instructions"}
      description="Added to every chat and automation in every workspace of the organization. The old version stays in history."
      submitLabel={clearing ? "Clear instructions" : "Save instructions"}
      pendingLabel="Saving…"
      submitDisabled={conflict || unchanged || tooLong}
      disabledReason={
        conflict
          ? "Review the current version first: keep your text or start from theirs."
          : undefined
      }
      onSubmit={async () => {
        await onSave(value, base.activationVersion);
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
      {conflict ? (
        <Notice
          tone="waiting"
          title="Someone else changed these instructions"
          live="polite"
          actionLayout="responsive"
          action={
            <div className="flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() =>
                  setBase({ content: policy.content, activationVersion: policy.activationVersion })
                }
              >
                Keep my text
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setValue(policy.content);
                  setBase({ content: policy.content, activationVersion: policy.activationVersion });
                }}
              >
                Use theirs
              </Button>
            </div>
          }
        >
          <p>
            Their version is below; your text is unchanged in the editor. Keep your text to save it
            over theirs, or start again from theirs.
          </p>
          <pre className="mt-2 max-h-48 overflow-auto rounded-og-md bg-og-surface-2 p-2 font-mono text-xs whitespace-pre-wrap">
            {policy.content || "(No instructions)"}
          </pre>
        </Notice>
      ) : null}
      <Field
        label="Instructions"
        hint="Markdown. Keep each rule short; put long procedures in an organization Skill."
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
