import { useState } from "react";

import { WorkspaceChecklist } from "@opengeni/react/app/components/workspace-reach";
import { Button } from "@opengeni/react/ui/button";
import { ChoiceCard, ChoiceCards } from "@opengeni/react/ui/choice-cards";
import { CheckboxField, Field } from "@opengeni/react/ui/field";
import {
  ACCESS_PRESET_CHOICES,
  ACCESS_PRESET_COPY,
  accessChoiceFor,
  choicePolicy,
  ORGANIZATION_PERMISSION_GROUPS,
  organizationPermissionLabel,
  type AccessChoice,
  type OrganizationAccessPolicy,
  type OrganizationWorkspaceScope,
} from "@/lib/organization-access";

/* ----------------------------------------------------------------------------
   What an organization key or a connected agent can do, and where. One block
   shared by the agent sign-in page, a connected agent's page and the
   organization API key form, so the same choice reads the same everywhere:

     Access         Full access / Everyday work / Read only, or Choose
                    permissions (grouped checkboxes)
     Available in   All workspaces, new ones too / Only selected workspaces

   For an agent acting as a person, `ceiling` is what that person can do:
   permissions beyond it stay visible but off, and the server caps the rest.
   -------------------------------------------------------------------------- */

export type AccessWorkspace = { id: string; name: string; personal?: boolean };

export function OrganizationAccessFields({
  organizationName,
  policy,
  onPolicyChange,
  workspaces,
  workspacesError = false,
  onRetryWorkspaces,
  ceiling,
  includesPersonal = false,
  forEachPerson = false,
  errors,
  disabled = false,
}: {
  organizationName: string;
  policy: OrganizationAccessPolicy;
  onPolicyChange: (next: OrganizationAccessPolicy) => void;
  workspaces: AccessWorkspace[] | null;
  workspacesError?: boolean;
  onRetryWorkspaces?: () => void;
  /** What the person can do themselves, when the agent acts as them. */
  ceiling?: ReadonlySet<string>;
  /** Acting as a person reaches their Personal workspace too. */
  includesPersonal?: boolean;
  /**
   * One setting for everyone's agents (auto-connect): each acts as its own
   * person, capped by what they can do, in their own Personal workspace too.
   */
  forEachPerson?: boolean;
  errors?: { permissions?: string; workspaces?: string };
  disabled?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-8">
      <AccessPresetFields
        policy={policy}
        onPolicyChange={onPolicyChange}
        {...(ceiling ? { ceiling } : {})}
        {...(errors?.permissions ? { error: errors.permissions } : {})}
        actsAsPerson={includesPersonal}
        forEachPerson={forEachPerson}
        disabled={disabled}
      />
      <WorkspaceScopeFields
        organizationName={organizationName}
        scope={policy.workspaceScope}
        onScopeChange={(workspaceScope) => onPolicyChange({ ...policy, workspaceScope })}
        workspaces={
          includesPersonal && !forEachPerson
            ? workspaces
            : (workspaces?.filter((workspace) => !workspace.personal) ?? null)
        }
        workspacesError={workspacesError}
        {...(onRetryWorkspaces ? { onRetryWorkspaces } : {})}
        includesPersonal={includesPersonal}
        forEachPerson={forEachPerson}
        {...(errors?.workspaces ? { error: errors.workspaces } : {})}
        disabled={disabled}
      />
    </div>
  );
}

/** Order-free identity of a policy's access, to tell our own changes from the parent's. */
function accessKey(policy: Pick<OrganizationAccessPolicy, "preset" | "permissions">): string {
  return `${policy.preset}:${[...policy.permissions].sort().join(",")}`;
}

/** The permissions the checklist shows; nothing else is ever sent from it. */
const SHOWN_PERMISSIONS = new Set(
  ORGANIZATION_PERMISSION_GROUPS.flatMap((group) => group.permissions),
);

/**
 * Full access, Everyday work or Read only; Choose permissions reveals the
 * grouped checklist. The checklist keeps its own picks: they start from the
 * access the fields opened with (on the sign-in page, today's default) and
 * then follow the person's own ticks; choosing a preset never overwrites
 * them, so Full access and back never ticks everything.
 */
export function AccessPresetFields({
  policy,
  onPolicyChange,
  ceiling,
  actsAsPerson = false,
  forEachPerson = false,
  error,
  disabled = false,
}: {
  policy: OrganizationAccessPolicy;
  onPolicyChange: (next: OrganizationAccessPolicy) => void;
  ceiling?: ReadonlySet<string>;
  actsAsPerson?: boolean;
  forEachPerson?: boolean;
  error?: string;
  disabled?: boolean;
}) {
  const canGrant = (permission: string) => !ceiling || ceiling.has(permission);
  const derived = accessChoiceFor(policy, ceiling);
  // Custom's own state: whether the checklist is open, and its picks. Reset
  // only when the parent replaces the access (another organization, Cancel),
  // never by choices made here.
  const fresh = () => ({
    open: derived === "custom",
    picks: [...policy.permissions] as string[],
    key: accessKey(policy),
  });
  const [custom, setCustom] = useState(fresh);
  let state = custom;
  if (accessKey(policy) !== custom.key) {
    state = fresh();
    setCustom(state);
  }
  const choice: AccessChoice = state.open || derived === "custom" ? "custom" : derived;
  const send = (next: OrganizationAccessPolicy, open: boolean, picks: string[]) => {
    setCustom({ open, picks, key: accessKey(next) });
    onPolicyChange(next);
  };
  const choosePreset = (next: Exclude<AccessChoice, "custom">) =>
    send(choicePolicy(next, policy, ceiling), false, state.picks);
  // Both ways into the checklist meet here, so it never sends a permission
  // it doesn't show or the person can't give.
  const pickPermissions = (picked: string[]) => {
    const permissions = picked.filter(
      (permission) => SHOWN_PERMISSIONS.has(permission) && canGrant(permission),
    );
    send(
      {
        ...policy,
        preset: "custom",
        permissions: permissions as OrganizationAccessPolicy["permissions"],
      },
      true,
      permissions,
    );
  };
  const chooseOwn = () => pickPermissions(state.picks);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ChoiceCards
        label="Access"
        value={choice === "custom" ? "" : choice}
        disabled={disabled}
        onValueChange={(next) => choosePreset(next as Exclude<AccessChoice, "custom">)}
        {...(choice !== "custom" && error ? { error } : {})}
      >
        {ACCESS_PRESET_CHOICES.map((preset) => (
          <ChoiceCard
            key={preset}
            value={preset}
            title={ACCESS_PRESET_COPY[preset].label}
            description={
              forEachPerson && preset === "full"
                ? "Everything each person can do themselves, including people, keys, billing and secret values."
                : actsAsPerson && preset === "full"
                  ? "Everything you can do yourself, including people, keys, billing and secret values."
                  : ACCESS_PRESET_COPY[preset].description
            }
          />
        ))}
      </ChoiceCards>
      {choice === "custom" ? (
        <Field label="Permissions" group error={error}>
          <PermissionChecklist
            selected={policy.permissions}
            canGrant={canGrant}
            disabled={disabled}
            onChange={pickPermissions}
          />
        </Field>
      ) : (
        <Button
          type="button"
          variant="link"
          size="sm"
          disabled={disabled}
          className="-mt-1 h-auto self-start px-0 text-sm font-medium text-fg-muted hover:text-fg"
          onClick={chooseOwn}
        >
          Choose permissions
        </Button>
      )}
    </div>
  );
}

/**
 * "All workspaces, new ones too" or a picked list: where a key or a connected
 * agent may act. The list is the same workspace checklist the "Available in"
 * control uses for things the organization shares.
 */
export function WorkspaceScopeFields({
  organizationName,
  scope,
  onScopeChange,
  workspaces,
  workspacesError = false,
  onRetryWorkspaces,
  includesPersonal = false,
  forEachPerson = false,
  error,
  disabled = false,
}: {
  organizationName: string;
  scope: OrganizationWorkspaceScope;
  onScopeChange: (next: OrganizationWorkspaceScope) => void;
  /** Workspaces it could reach; null while loading. */
  workspaces: AccessWorkspace[] | null;
  workspacesError?: boolean;
  onRetryWorkspaces?: () => void;
  includesPersonal?: boolean;
  forEachPerson?: boolean;
  error?: string;
  disabled?: boolean;
}) {
  const selected = scope.kind === "selected" ? scope : null;
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ChoiceCards
        label="Available in"
        value={scope.kind}
        disabled={disabled}
        onValueChange={(next) =>
          onScopeChange(
            next === "selected" ? { kind: "selected", workspaceIds: [] } : { kind: "all" },
          )
        }
      >
        <ChoiceCard
          value="all"
          title={`All workspaces in ${organizationName}`}
          description={
            forEachPerson
              ? "Every workspace each person can open, including new ones and their Personal workspace."
              : includesPersonal
                ? "Every workspace you can open, including new ones and your Personal workspace."
                : "Every shared workspace, including new ones."
          }
        />
        <ChoiceCard
          value="selected"
          title="Only selected workspaces"
          description="Workspaces added later aren't included."
        />
      </ChoiceCards>
      {selected ? (
        <WorkspaceChecklist
          workspaces={workspaces}
          workspacesError={workspacesError}
          onRetryWorkspaces={onRetryWorkspaces}
          selected={selected.workspaceIds}
          onSelectedChange={(workspaceIds) => onScopeChange({ kind: "selected", workspaceIds })}
          disabled={disabled}
          error={error}
        />
      ) : null}
    </div>
  );
}

/**
 * Every permission in groups people recognise, in plain words (the raw scope
 * shows on hover); ones beyond the ceiling stay visible, off, saying why.
 */
export function PermissionChecklist({
  selected,
  canGrant,
  withheldHint = "beyond your own access",
  disabled = false,
  onChange,
}: {
  selected: readonly string[];
  canGrant: (permission: string) => boolean;
  /** Why a permission is off, naming who can give it; per permission when they differ. */
  withheldHint?: string | ((permission: string) => string);
  disabled?: boolean;
  onChange: (next: string[]) => void;
}) {
  return (
    <div className="@container/permissions min-w-0">
      <div className="grid min-w-0 gap-x-6 gap-y-6 @[34rem]/permissions:grid-cols-2">
        {ORGANIZATION_PERMISSION_GROUPS.map((group) => (
          <fieldset key={group.label} className="m-0 min-w-0 border-0 p-0">
            <legend className="mb-2 p-0 text-xs leading-4.5 font-medium text-fg">
              {group.label}
            </legend>
            <div className="flex min-w-0 flex-col gap-3">
              {group.permissions.map((permission) => {
                const allowed = canGrant(permission);
                return (
                  <CheckboxField
                    key={permission}
                    label={
                      <span title={permission}>{organizationPermissionLabel(permission)}</span>
                    }
                    disabledReason={
                      allowed
                        ? undefined
                        : sentenceCase(
                            typeof withheldHint === "function"
                              ? withheldHint(permission)
                              : withheldHint,
                          )
                    }
                    checked={allowed && selected.includes(permission)}
                    disabled={disabled || !allowed}
                    onCheckedChange={(checked) =>
                      onChange(
                        checked
                          ? [...new Set([...selected, permission])]
                          : selected.filter((each) => each !== permission),
                      )
                    }
                  />
                );
              })}
            </div>
          </fieldset>
        ))}
      </div>
    </div>
  );
}

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
