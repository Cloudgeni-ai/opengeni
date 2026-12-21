import { PencilIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { RowButton } from "@opengeni/react/ui/page-actions";
import { CopyField } from "@opengeni/react/ui/copy-field";
import { ErrorMessage } from "@opengeni/react/ui/error-message";
import { Field, TextInput } from "@opengeni/react/ui/field";
import { FormDialog } from "@opengeni/react/ui/form-dialog";
import { Section } from "@opengeni/react/ui/section";
import { SettingRow, SettingRowGroup, SettingRowSkeleton } from "@opengeni/react/ui/setting-row";
import { apiErrorDetails, userErrorTextWithoutReference } from "@opengeni/react/ui/api-error";

import { useOrganizationDirectory } from "./organization-directory";
import { OrganizationInstructionsSection } from "./organization-instructions";

/* ----------------------------------------------------------------------------
   Organization settings > General: two plain rows, Name and Organization ID,
   then the organization instructions every agent follows.
   -------------------------------------------------------------------------- */

export function OrganizationGeneralPage() {
  const directory = useOrganizationDirectory();
  const [renameOpen, setRenameOpen] = useState(false);
  const overview = directory.overview;
  const organization = overview.value?.organization ?? null;

  if (overview.error && !organization) {
    return (
      <ErrorMessage
        variant="inline"
        title="Couldn't load the organization."
        action={<RowButton onClick={() => void directory.reload()}>Try again</RowButton>}
        {...apiErrorDetails(overview.error)}
      >
        {userErrorTextWithoutReference(overview.error)}
      </ErrorMessage>
    );
  }

  return (
    <>
      <Section title="Details">
        <SettingRowGroup>
          {!organization ? (
            <SettingRowSkeleton />
          ) : (
            <>
              <SettingRow
                label="Name"
                description={<RowValue>{organization.name}</RowValue>}
                control={
                  <RowButton
                    aria-label={`Rename organization ${organization.name}`}
                    onClick={() => setRenameOpen(true)}
                  >
                    <PencilIcon aria-hidden="true" />
                    Rename
                  </RowButton>
                }
              />
              <SettingRow
                label="Organization ID"
                description={
                  <span className="mt-0.5 flex min-w-0">
                    <CopyField value={organization.id} label="organization ID" truncate="middle" />
                  </span>
                }
              />
            </>
          )}
        </SettingRowGroup>
        {organization ? (
          <RenameOrganizationDialog
            open={renameOpen}
            onOpenChange={setRenameOpen}
            name={organization.name}
            onSave={directory.renameOrganization}
            singleUser={directory.singleUser}
          />
        ) : null}
      </Section>
      {organization ? <OrganizationInstructionsSection organizationId={organization.id} /> : null}
    </>
  );
}

/** A row's current value: 14px in the title color, under the label. */
function RowValue({ children }: { children: ReactNode }) {
  return <span className="mt-0.5 block text-sm leading-5 break-words text-fg">{children}</span>;
}

function RenameOrganizationDialog({
  open,
  onOpenChange,
  name,
  onSave,
  singleUser,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  onSave: (name: string) => Promise<void>;
  singleUser: boolean;
}) {
  const [value, setValue] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const trimmed = value.trim();
  useEffect(() => {
    if (!open) return;
    setValue(name);
    setError(null);
  }, [name, open]);
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title="Rename organization"
      description={
        singleUser ? undefined : "Everyone in the organization sees the new name right away."
      }
      submitLabel="Rename"
      pendingLabel="Renaming…"
      submitDisabled={trimmed === name}
      onSubmit={async () => {
        if (!trimmed) {
          setError("Name the organization.");
          return false;
        }
        await onSave(trimmed);
        toast.success(`Renamed the organization to ${trimmed}`);
        return true;
      }}
      onSubmitted={() => onOpenChange(false)}
    >
      <Field label="Name" error={error ?? undefined}>
        <TextInput
          value={value}
          maxLength={120}
          suppressAutofill
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
        />
      </Field>
    </FormDialog>
  );
}
