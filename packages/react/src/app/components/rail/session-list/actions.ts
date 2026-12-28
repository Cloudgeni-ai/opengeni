import type { SessionFocusTarget } from "../../../lib/session-focus";
import type { RailSession as Session } from "../../../lib/session-list-entry";
import type { Session as SessionDetails } from "../../../types";

export type RenameFn = (
  workspaceId: string,
  sessionId: string,
  title: string,
) => Promise<SessionDetails | null>;

export type PinFn = (
  session: Session,
  pinned: boolean,
  restoreFocusTo?: SessionFocusTarget,
) => Promise<Session | null>;

export type MoveToChannelFn = (
  session: Session,
  channelId: string | null,
  restoreFocusTo?: SessionFocusTarget,
) => Promise<void>;

export const PROJECT_DRAG_TYPE = "application/x-opengeni-project";

export type UpdateAttentionFn = (
  session: Session,
  update: { unread?: boolean; activelyWorking?: boolean },
) => Promise<void>;

export type ArchiveFn = (
  session: Session,
  archived: boolean,
  restoreFocusTo?: SessionFocusTarget,
) => Promise<void>;

export type RequestDeleteFn = (session: Session) => void;

export type PinOverride = { session: Session; operation: number };
