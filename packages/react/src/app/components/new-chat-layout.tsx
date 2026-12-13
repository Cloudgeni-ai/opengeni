import type { ReactNode } from "react";

import { cn } from "../lib/utils";

/**
 * Home (a new chat): the composer sits at the bottom, exactly where a chat's
 * composer sits, so the first message doesn't move it. The heading sits in the
 * free space above, and the recent chats right above the composer. On a phone
 * the chats list takes the heading's place, as in the phone app, but only once
 * it actually shows chats: a new person still sees the heading.
 */
export function NewChatLayout(props: {
  /** The heading. */
  heading: ReactNode;
  /** Actions under the heading that stay on a phone too (Add credits, a host's starters). */
  extras?: ReactNode | undefined;
  /**
   * Keep the heading and its extras unseen, in place, while what goes under
   * the heading is still loading, so the heading doesn't jump when it shows.
   * The composer and chats stay usable.
   */
  holdHeading?: boolean | undefined;
  /**
   * Recent chats above the composer (on a phone, in place of the heading).
   * Null hides it.
   */
  chats?: ReactNode | undefined;
  /** `chats` currently lists at least one chat, so on a phone it replaces the heading. */
  chatsShown?: boolean | undefined;
  /** Notices about this message (credits, a selected Skill), right above the composer. */
  notices?: ReactNode | undefined;
  /** The quiet setup row above the composer: agent, project, where it runs. */
  setupRow?: ReactNode | undefined;
  composer: ReactNode;
  /** Lines under the composer (failures, where it runs). */
  below?: ReactNode | undefined;
  /** Dialogs and other out-of-flow content. */
  children?: ReactNode | undefined;
  className?: string | undefined;
}) {
  const phoneHidesHeading = Boolean(props.chats) && props.chatsShown === true;
  return (
    <div
      data-workspace-scroll-owner="self-managed"
      data-window-top-page
      data-new-chat-layout=""
      className={cn("flex min-h-0 flex-1 flex-col", props.className)}
    >
      {props.children}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 sm:px-6">
        <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col">
          <section
            className={cn(
              "flex flex-1 flex-col items-center justify-center gap-2 py-10 text-center",
              phoneHidesHeading && !props.extras && "max-sm:hidden",
              props.holdHeading && "invisible",
            )}
            data-heading-held={props.holdHeading ? "" : undefined}
          >
            <div
              className={cn(
                "flex flex-col items-center gap-2",
                phoneHidesHeading && "max-sm:hidden",
              )}
            >
              {props.heading}
            </div>
            {props.extras}
          </section>
          {props.chats ? (
            <div className="flex-1 pt-3 pb-2 sm:flex-none sm:px-2 sm:pt-0 sm:pb-5">
              {props.chats}
            </div>
          ) : null}
        </div>
      </div>
      <div className="shrink-0 px-4 pb-4 sm:px-6">
        <div className="mx-auto w-full max-w-3xl">
          {props.notices}
          {props.setupRow}
          {props.composer}
          {props.below}
        </div>
      </div>
    </div>
  );
}
