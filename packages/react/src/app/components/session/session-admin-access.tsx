import type { SessionAdminAccess } from "@opengeni/sdk";
import { ShieldCheckIcon, ShieldOffIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "../../lib/toast";

import { Button } from "../../../ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../../ui/dropdown-menu";
import { Field, FieldStack } from "../../../ui/field";
import { FormDialog } from "../../../ui/form-dialog";
import { SegmentedControl } from "../../../ui/segmented-control";
import { useAppContext } from "../../app-context";
import { hasInbox } from "../../lib/inbox";
import { useSessionUiFeature } from "../../lib/session-ui-features";
import { peekSharedQuery, sharedQueryWriter, useSharedQuery } from "../../lib/shared-query";
import {
  accessEndedEffect,
  accessEndedText,
  accessOnText,
  activeSessionAccess,
  ADMIN_ACCESS_DURATIONS,
  ADMIN_ACCESS_GRANT_DESCRIPTION,
  adminAccessDurationHours as durationHours,
  adminAccessGrantedByText as grantedByText,
  defaultAccessDuration,
  endsText,
  offersWorkspaceAccess,
  SESSION_ACCESS_REACHES,
  sessionAccessConcerns,
  WORKSPACE_ACCESS_GRANT_DESCRIPTION,
  type AdminAccessDuration,
  type SessionAccessReach,
  withKnownWorkspaceAccess,
} from "../../../session-admin-access-model";
import { userErrorText } from "../../../ui/api-error";

export { ADMIN_ACCESS_DURATIONS, endsText, type AdminAccessDuration };

/* ----------------------------------------------------------------------------
   Full access for one session (named "admin access" in the API). Any member
   gives a session they started their own access (when the organization allows
   it, in Organization settings > Security & data): in this workspace, where its
   agent then changes things without asking, or everywhere they can, as them and
   never more. For an hour, a few hours, a day or with no time limit. The header
   shows a small shield while it is on, with how far it reaches, when it ends and
   a one-click way to turn it off. When a time limit runs out, the chat says so.
   -------------------------------------------------------------------------- */

export type SessionAdminAccessControl = {
  state: SessionAdminAccess;
  busy: boolean;
  grant: (reach: SessionAccessReach, duration: AdminAccessDuration) => Promise<void>;
  /** Approve a waiting action and give full access in the workspace: both, or neither. */
  approve: (approvalId: string) => Promise<void>;
  revoke: () => void;
  /** Stop saying that access ended. */
  dismissEnded: () => void;
};

/** Shared by the header, the notice above the composer and the approval cards. */
export function useSessionAdminAccess(session: {
  workspaceId: string;
  id: string;
}): SessionAdminAccessControl | null {
  const context = useAppContext();
  const client = context.client;
  const applies = useSessionUiFeature("adminAccess") && hasInbox(context.accessContext);
  const [busy, setBusy] = useState(false);
  const key = useMemo(
    () => ["session-admin-access", session.workspaceId, session.id],
    [session.id, session.workspaceId],
  );
  const keepKnown = useCallback(
    (answer: SessionAdminAccess, before?: SessionAdminAccess | null) =>
      withKnownWorkspaceAccess(
        peekSharedQuery<SessionAdminAccess>(client, key)?.data ?? before,
        answer,
      ),
    [client, key],
  );
  // Older servers, or no access to read it: nothing to show.
  const { data: state, refresh } = useSharedQuery(
    client,
    key,
    useCallback(
      async () => keepKnown(await client.getSessionAdminAccess(session.workspaceId, session.id)),
      [client, keepKnown, session.id, session.workspaceId],
    ),
    { enabled: applies },
  );
  const access = state ? activeSessionAccess(state) : null;

  // When a time limit is reached, read it again: the shield goes away and the chat says so.
  const expiresAt = access?.expiresAt ?? null;
  useEffect(() => {
    if (!expiresAt) return;
    const delay = Date.parse(expiresAt) - Date.now();
    if (!Number.isFinite(delay)) return;
    const timer = setTimeout(
      () => void refresh(),
      Math.min(Math.max(delay + 1_000, 0), 2_147_000_000),
    );
    return () => clearTimeout(timer);
  }, [expiresAt, refresh]);

  const reachNow = access?.reach ?? null;
  const grant = useCallback(
    async (reach: SessionAccessReach, duration: AdminAccessDuration) => {
      setBusy(true);
      const write = sharedQueryWriter(client);
      const input = { durationHours: durationHours(duration) };
      try {
        const value = await (reach === "workspace"
          ? client.grantSessionWorkspaceAccess(session.workspaceId, session.id, input)
          : client.grantSessionAdminAccess(session.workspaceId, session.id, input));
        write(key, keepKnown(value));
        const ends = endsText(activeSessionAccess(value)?.expiresAt ?? null);
        if (reachNow === reach) toast.success("Full access updated", { description: ends });
        else
          toast.success(
            reach === "workspace"
              ? "This chat has full access in this workspace"
              : "This chat has full access",
            {
              description: `Its agent can use it from its next message. ${ends}.`,
            },
          );
      } finally {
        setBusy(false);
      }
    },
    [client, keepKnown, key, reachNow, session.id, session.workspaceId],
  );

  const approve = useCallback(
    async (approvalId: string) => {
      setBusy(true);
      const write = sharedQueryWriter(client);
      try {
        const { access: given } = await client.approveWithWorkspaceAccess(
          session.workspaceId,
          session.id,
          {
            approvalId,
            clientEventId: crypto.randomUUID(),
          },
        );
        write(key, given);
        toast.success("This chat has full access in this workspace", {
          description: `${endsText(activeSessionAccess(given)?.expiresAt ?? null)}.`,
        });
      } catch (error) {
        // It may have been done although the answer was lost.
        void refresh();
        throw error;
      } finally {
        setBusy(false);
      }
    },
    [client, key, refresh, session.id, session.workspaceId],
  );

  const end = useCallback(
    (endedOnly: boolean) => {
      if (busy) return;
      setBusy(true);
      const write = sharedQueryWriter(client);
      client
        .revokeSessionAdminAccess(session.workspaceId, session.id, { endedOnly })
        .then((answer) => {
          const value = keepKnown(answer, state);
          write(key, value);
          if (endedOnly) return;
          if (value !== answer) throw new Error("Try again in a moment.");
          toast.success("Full access is off for this chat");
        })
        .catch((error: unknown) => {
          toast.error(endedOnly ? "Couldn't dismiss this" : "Couldn't turn off full access", {
            description: userErrorText(error),
          });
        })
        .finally(() => setBusy(false));
    },
    [busy, client, keepKnown, key, session.id, session.workspaceId, state],
  );
  const revoke = useCallback(() => end(false), [end]);
  const dismissEnded = useCallback(() => end(true), [end]);

  if (!state || !sessionAccessConcerns(state)) return null;
  return { state, busy, grant, approve, revoke, dismissEnded };
}

/** Says that the session's access reached its time limit, to the person who gave it. */
export function SessionAccessEndedNotice({ control }: { control: SessionAdminAccessControl }) {
  const [giving, setGiving] = useState(false);
  const { ended, canGrant } = control.state;
  if (!ended) return null;
  return (
    <div
      role="status"
      data-session-access-ended=""
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5 px-3.5 pt-2.5 text-sm md:px-4"
    >
      <ShieldOffIcon aria-hidden className="size-3.5 shrink-0 text-og-status-waiting" />
      <p className="min-w-0 flex-1 basis-48 text-og-fg-muted">
        <span className="font-medium text-og-fg">{accessEndedText(ended)}</span>{" "}
        {accessEndedEffect(control.state)}
      </p>
      <span className="flex shrink-0 items-center gap-1">
        {canGrant ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={control.busy}
            onClick={() => setGiving(true)}
          >
            Give it again…
          </Button>
        ) : null}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label="Dismiss"
          disabled={control.busy}
          onClick={control.dismissEnded}
        >
          <XIcon />
        </Button>
      </span>
      <GrantSessionAdminAccessDialog
        control={control}
        open={giving}
        onOpenChange={setGiving}
        initialReach={ended.reach}
      />
    </div>
  );
}

/** The small shield beside the title while the session has full access. */
export function SessionAdminAccessIndicator({
  control,
  onChangeTimeLimit,
}: {
  control: SessionAdminAccessControl;
  /** Opens the time limit dialog; shown to the person who can give access. */
  onChangeTimeLimit?: (() => void) | undefined;
}) {
  const reach = activeSessionAccess(control.state)?.reach;
  if (!reach) return null;
  return <ActiveIndicator control={control} reach={reach} onChangeTimeLimit={onChangeTimeLimit} />;
}

function ActiveIndicator({
  control,
  reach,
  onChangeTimeLimit,
}: {
  control: SessionAdminAccessControl;
  reach: SessionAccessReach;
  onChangeTimeLimit?: (() => void) | undefined;
}) {
  // Opening the dialog waits for the menu to close, so the menu's focus
  // restoration can't pull focus out of the dialog.
  const afterClose = useRef<(() => void) | null>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={accessOnText(reach)}
          title={accessOnText(reach)}
          data-session-admin-access={reach}
          className="inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 text-og-2xs text-og-fg-muted transition-colors hover:text-og-fg focus-visible:outline-2 focus-visible:outline-og-accent/55 pointer-coarse:min-h-11"
        >
          <ShieldCheckIcon aria-hidden="true" className="size-3 shrink-0 text-og-status-waiting" />
          <span className="hidden sm:inline">
            {reach === "workspace" ? "Full access here" : "Full access"}
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-72"
        onCloseAutoFocus={(event) => {
          const action = afterClose.current;
          if (!action) return;
          afterClose.current = null;
          event.preventDefault();
          action();
        }}
      >
        <SessionAdminAccessMenuItems
          control={control}
          onChangeTimeLimit={onChangeTimeLimit}
          runAfterClose={(action) => {
            afterClose.current = action;
          }}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * What full access is and how to change it, as menu items: the shield's own
 * menu, or the header's "…" menu when the shield has no room beside the title.
 * `runAfterClose` runs an action once the menu has closed.
 */
export function SessionAdminAccessMenuItems({
  control,
  onChangeTimeLimit,
  runAfterClose,
}: {
  control: SessionAdminAccessControl;
  onChangeTimeLimit?: (() => void) | undefined;
  runAfterClose: (action: () => void) => void;
}) {
  const access = activeSessionAccess(control.state);
  if (!access) return null;
  const changeTimeLimit = control.state.canGrant ? onChangeTimeLimit : undefined;
  return (
    <>
      <div className="px-2 py-1.5 text-xs text-og-fg-muted">
        <p className="flex items-center gap-1.5 font-medium text-og-fg">
          <ShieldCheckIcon aria-hidden="true" className="size-3 shrink-0 text-og-status-waiting" />
          {accessOnText(access.reach)}
        </p>
        <p className="mt-1">{grantedByText(control.state)}</p>
        <p className="mt-1" data-session-admin-access-ends="">
          {endsText(access.expiresAt)}.
        </p>
      </div>
      {changeTimeLimit || control.state.canRevoke ? <DropdownMenuSeparator /> : null}
      {changeTimeLimit ? (
        <DropdownMenuItem disabled={control.busy} onSelect={() => runAfterClose(changeTimeLimit)}>
          {offersWorkspaceAccess(control.state) ? "Change full access…" : "Change time limit…"}
        </DropdownMenuItem>
      ) : null}
      {control.state.canRevoke ? (
        <DropdownMenuItem disabled={control.busy} onSelect={() => control.revoke()}>
          Turn off full access
        </DropdownMenuItem>
      ) : null}
    </>
  );
}

/** Shown until the person has chosen how far it reaches: nothing is chosen for them. */
const ACCESS_REACH_QUESTION =
  "Choose one. With “This workspace”, its agent still asks you before it reads or changes anything outside it. With “Everywhere”, it doesn't ask.";

/** Gives this session full access, or changes how far it reaches and how long it lasts. */
export function GrantSessionAdminAccessDialog({
  control,
  open,
  onOpenChange,
  initialReach,
}: {
  control: SessionAdminAccessControl;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Chosen first; otherwise what is on now or just ended. With neither, the person chooses. */
  initialReach?: SessionAccessReach | undefined;
}) {
  const access = activeSessionAccess(control.state);
  const choosesReach = offersWorkspaceAccess(control.state);
  const firstReach = choosesReach
    ? (initialReach ?? access?.reach ?? control.state.ended?.reach ?? null)
    : "everywhere";
  const firstDuration = firstReach && defaultAccessDuration(firstReach);
  const [reach, setReach] = useState<SessionAccessReach | null>(firstReach);
  const [duration, setDuration] = useState<AdminAccessDuration | null>(firstDuration);
  useEffect(() => {
    if (!open) return;
    setReach(firstReach);
    setDuration(firstDuration);
    // Only as it opens: a change meanwhile never undoes what the person chose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const chooseReach = (next: SessionAccessReach) => {
    setReach(next);
    // A time limit picked before where is kept.
    setDuration(reach === null && duration !== null ? duration : defaultAccessDuration(next));
  };
  const meaning =
    reach === null
      ? ACCESS_REACH_QUESTION
      : reach === "workspace"
        ? WORKSPACE_ACCESS_GRANT_DESCRIPTION
        : ADMIN_ACCESS_GRANT_DESCRIPTION;
  const turnOff = "You can turn it off at any time from the shield beside the title.";
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      size="sm"
      title={
        access
          ? choosesReach
            ? "Change full access"
            : "Change the time limit"
          : choosesReach
            ? "Give this chat full access?"
            : "Give this chat your full access?"
      }
      description={
        access ? "What you choose starts now." : choosesReach ? turnOff : `${meaning} ${turnOff}`
      }
      submitLabel={access ? "Save" : "Give full access"}
      pendingLabel={access ? "Saving…" : "Giving access…"}
      initialFocus="cancel"
      submitDisabled={reach === null || duration === null}
      onSubmit={async () => {
        if (reach === null || duration === null) return false;
        await control.grant(reach, duration);
        return true;
      }}
      onSubmitted={() => onOpenChange(false)}
    >
      <FieldStack>
        {choosesReach ? (
          <Field label="Where" group hint={meaning}>
            <SegmentedControl
              fullWidth
              options={SESSION_ACCESS_REACHES}
              value={reach}
              onValueChange={chooseReach}
            />
          </Field>
        ) : null}
        <Field label="How long" group hint={durationHint(duration)}>
          <SegmentedControl
            fullWidth
            options={ADMIN_ACCESS_DURATIONS}
            value={duration}
            onValueChange={setDuration}
          />
        </Field>
      </FieldStack>
    </FormDialog>
  );
}

function durationHint(duration: AdminAccessDuration | null): string {
  if (duration === null) return "You can change it later.";
  if (duration === "none") return "It stays on until you turn it off.";
  const hours = durationHours(duration)!;
  return `${endsText(new Date(Date.now() + hours * 3_600_000).toISOString())}.`;
}
