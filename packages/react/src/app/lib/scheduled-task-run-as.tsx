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
import { apiErrorFacts } from "../../ui/api-error";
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

/** It was made as the workspace but couldn't be turned on, with the server's reason if known. */
export function runsAsNotStartedMessage(name: string, reason?: string): string {
  return `"${name}" was saved but couldn't be turned on, so it's paused.${reason ? ` ${reason}` : ""}`;
}

/** Turning it on got no answer, and reading it back failed too. */
export function runsAsUnconfirmedMessage(name: string): string {
  return `"${name}" was saved, but it couldn't be confirmed as turned on.`;
}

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

type CreateScheduledTaskRequestOf = Parameters<OpenGeniClient["createScheduledTask"]>[1];

/**
 * Creates a schedule, and one that runs as the workspace safely: it is made
 * paused, so nothing runs until the server's answer shows nobody owns it (an
 * older server would have made the person the owner, and an event could
 * otherwise start a run as them first), and only then turned on. Once made,
 * it is returned rather than an error, so a retried Save can't make a second
 * one; `onNotStarted` gets the message to show when it isn't known to be on,
 * and whether it is known to be paused (false: its state couldn't be read).
 * When the server refuses to
 * turn it on (for example an agent's setup isn't finished), it is removed
 * again and that refusal thrown, as if it had been refused at creation.
 */
export async function createScheduledTaskRunningAs(
  client: Pick<
    OpenGeniClient,
    | "createScheduledTask"
    | "deleteScheduledTask"
    | "getScheduledTask"
    | "pauseScheduledTask"
    | "resumeScheduledTask"
  >,
  workspaceId: string,
  request: CreateScheduledTaskRequestOf,
  runAs: ScheduledTaskRunAs | undefined,
  onNotStarted?: (message: string, knownPaused: boolean) => void,
): Promise<ScheduledTask> {
  if (runAs !== "workspace") return await client.createScheduledTask(workspaceId, request);
  const turnOn = (request.status ?? "active") === "active";
  const created = await confirmCreatedRunsAs(
    client,
    workspaceId,
    await client.createScheduledTask(workspaceId, { ...request, status: "paused" }),
    runAs,
  );
  if (!turnOn) return created;
  try {
    return await client.resumeScheduledTask(workspaceId, created.id);
  } catch (error) {
    const refused = definiteRefusal(error);
    if (refused) {
      const removed = await client.deleteScheduledTask(workspaceId, created.id).then(
        () => true,
        () => false,
      );
      if (removed) throw error;
    }
    // It may have turned on with the answer lost: read it back.
    const current = await client.getScheduledTask(workspaceId, created.id).catch(() => null);
    if (!current) {
      onNotStarted?.(runsAsUnconfirmedMessage(created.name), false);
      return created;
    }
    if (current.status !== "active")
      onNotStarted?.(
        runsAsNotStartedMessage(
          current.name,
          refused ? apiErrorFacts(error).serverMessage : undefined,
        ),
        true,
      );
    return current;
  }
}

/** The server answered no: nothing was turned on, and trying again won't change it. */
function definiteRefusal(error: unknown): boolean {
  const status = apiErrorFacts(error).status;
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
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
