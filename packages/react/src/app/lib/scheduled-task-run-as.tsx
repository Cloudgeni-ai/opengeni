/**
 * "Runs as: You | The workspace" when a person creates a schedule
 * (docs/scheduled-task-access.md, Who owns a schedule). The workspace makes a
 * schedule nobody owns: its runs use only workspace connections and secrets,
 * nobody is notified, and anyone who can manage automations may change it.
 * Chosen once, at creation.
 */
import type {
  AccessContext,
  ClientConfig,
  OpenGeniClient,
  ScheduledTask,
  ScheduledTaskRunAs,
  Workspace,
} from "@opengeni/sdk";
import { Field, useField } from "../../ui/field";
import { SegmentedControl } from "../../ui/segmented-control";
import { hasWorkspacePermission } from "./permissions";

export type { ScheduledTaskRunAs };

export const RUNS_AS_WORKSPACE_HINT =
  "Uses only workspace connections and secrets. It can't notify anyone. Anyone who can manage automations can edit it.";

const RUNS_AS_OPTIONS = [
  { value: "creator", label: "You" },
  { value: "workspace", label: "The workspace" },
] as const satisfies readonly { value: ScheduledTaskRunAs; label: string }[];

/**
 * Whether to offer the choice: the server accepts it (older servers would
 * quietly make the person the owner), the person may manage automations, the
 * schedule is shared with the workspace, the caller is not an API key
 * (whose schedules are ownerless already), and it isn't a Personal workspace,
 * whose connections are the person's own. The server makes the final call:
 * only a signed-in person may choose it.
 */
export function canChooseRunsAsWorkspace(input: {
  clientConfig: ClientConfig | null | undefined;
  accessContext: AccessContext | null | undefined;
  workspaceId: string;
  workspace?: Pick<Workspace, "kind"> | null | undefined;
}): boolean {
  return (
    input.clientConfig?.scheduledTaskRunAsWorkspace === true &&
    input.workspace?.kind !== "personal" &&
    !input.accessContext?.credential &&
    hasWorkspacePermission(input.accessContext ?? null, input.workspaceId, "scheduled_tasks:manage")
  );
}

export const RUNS_AS_UNSUPPORTED_MESSAGE =
  "This server can't make an automation run as the workspace yet, so nothing was saved. Try again in a few minutes.";

/** The older server's schedule couldn't be removed again. */
export function runsAsLeftoverMessage(name: string, paused: boolean): string {
  return paused
    ? `This server made "${name}" run as you instead of the workspace and couldn't remove it, so it's paused. Delete it from Automations.`
    : `This server made "${name}" run as you instead of the workspace and couldn't remove or pause it. Delete it from Automations.`;
}

/**
 * A rolling deploy can route the create to an older server that ignores
 * `runAs` and makes the person the owner. That schedule is removed again and
 * the person is told, so it never quietly runs as them. When it can't be
 * removed it is paused, and the message names it.
 */
export async function confirmCreatedRunsAs(
  client: Pick<OpenGeniClient, "deleteScheduledTask" | "pauseScheduledTask">,
  workspaceId: string,
  created: ScheduledTask,
  runAs: ScheduledTaskRunAs | undefined,
): Promise<ScheduledTask> {
  if (runAs !== "workspace" || created.ownerSubjectId == null) return created;
  const removed = await client.deleteScheduledTask(workspaceId, created.id).then(
    () => true,
    () => false,
  );
  if (removed) throw new Error(RUNS_AS_UNSUPPORTED_MESSAGE);
  const paused = await client.pauseScheduledTask(workspaceId, created.id).then(
    () => true,
    () => false,
  );
  throw new Error(runsAsLeftoverMessage(created.name, paused));
}

/** The one control, with its line when The workspace is chosen. */
export function RunsAsField({
  value,
  onValueChange,
  disabledReason,
}: {
  value: ScheduledTaskRunAs;
  onValueChange: (value: ScheduledTaskRunAs) => void;
  /** Why The workspace can't be chosen here (an Only me chat, say). */
  disabledReason?: string | null | undefined;
}) {
  return (
    <Field label="Runs as" hint={value === "workspace" ? RUNS_AS_WORKSPACE_HINT : undefined}>
      <RunsAsControl value={value} onValueChange={onValueChange} disabledReason={disabledReason} />
    </Field>
  );
}

function RunsAsControl({
  value,
  onValueChange,
  disabledReason,
}: {
  value: ScheduledTaskRunAs;
  onValueChange: (value: ScheduledTaskRunAs) => void;
  disabledReason?: string | null | undefined;
}) {
  const field = useField();
  return (
    <SegmentedControl<ScheduledTaskRunAs>
      data-runs-as={value}
      className="self-start"
      aria-labelledby={field?.labelId}
      aria-describedby={field?.describedBy}
      value={value}
      onValueChange={onValueChange}
      options={RUNS_AS_OPTIONS.map((option) =>
        option.value === "workspace" && disabledReason
          ? { ...option, disabled: true, disabledReason }
          : option,
      )}
    />
  );
}
