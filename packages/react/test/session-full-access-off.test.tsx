// During an upgrade a request can still reach a server from before access in a
// chat's own workspace existed. It turns nothing off and says nothing is on;
// the shield must stay and the person must hear that it didn't work.
import { afterEach, expect, spyOn, test } from "bun:test";
import type { SessionAdminAccess } from "@opengeni/sdk";
import { toast as pageToast } from "sonner";

import type { AppContextValue } from "../src/app/app-context";
import { SESSION_ID, WORKSPACE_ID } from "./fake-client";
import { actRun, flush, registerDom, renderComponent } from "./render-hook";

const { AppContext } = await import("../src/app/app-context");
const { invalidateSharedQueries } = await import("../src/app/lib/shared-query");
const { SessionAccessEndedNotice, SessionAdminAccessIndicator, useSessionAdminAccess } =
  await import("../src/app/components/session/session-admin-access");

registerDom();

const ADA = { subjectId: "user:one", name: "Ada" };
const AT = "2026-12-26T10:00:00.000Z";
const OFF = { active: false, grantedBy: null, grantedAt: null, expiresAt: null };
const ON = { active: true, grantedBy: ADA, grantedAt: AT, expiresAt: null };
/** What the last release before access in the workspace answers: these fields and no others. */
const older = (values: object = {}) =>
  ({ ...OFF, allowed: true, canGrant: true, canRevoke: false, ...values }) as SessionAdminAccess;
const newer = (values: object = {}) =>
  ({ ...older(), workspaceAccess: OFF, ended: null, ...values }) as SessionAdminAccess;
const HERE = newer({ workspaceAccess: ON, canRevoke: true });

type Answer = SessionAdminAccess | Error;
const FAILED = ["Couldn't turn off full access", { description: "Try again in a moment." }];

const success = spyOn(pageToast, "success");
const failure = spyOn(pageToast, "error");
const unmounts: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
  success.mockClear();
  failure.mockClear();
});

const contextWith = (client: object) =>
  ({
    client,
    accessContext: { mode: "managed", subjectId: "user:one" },
  }) as unknown as AppContextValue;

async function openChat(first: SessionAdminAccess) {
  let read: Answer = first;
  const answers: Answer[] = [];
  const sent: unknown[] = [];
  const next = (value: Answer | undefined) => {
    if (!value) throw new Error("no answer prepared");
    if (value instanceof Error) throw value;
    return value;
  };
  const client = {
    getSessionAdminAccess: async () => next(read),
    grantSessionAdminAccess: async () => next(answers.shift()),
    revokeSessionAdminAccess: async (_workspace: string, _session: string, options: unknown) => {
      sent.push(options);
      return next(answers.shift());
    },
  };
  const context = contextWith(client);
  let control: ReturnType<typeof useSessionAdminAccess> = null;
  const session = { workspaceId: WORKSPACE_ID, id: SESSION_ID };
  function Chat() {
    control = useSessionAdminAccess(session);
    return control ? (
      <>
        <SessionAdminAccessIndicator control={control} />
        <SessionAccessEndedNotice control={control} />
      </>
    ) : null;
  }
  const view = await renderComponent(
    <AppContext.Provider value={context}>
      <Chat />
    </AppContext.Provider>,
  );
  unmounts.push(view.unmount);
  await flush(10);
  return {
    sent,
    /** The shield beside the title: how far access reaches, or null when it is hidden. */
    shield: () =>
      view.container
        .querySelector("[data-session-admin-access]")
        ?.getAttribute("data-session-admin-access") ?? null,
    control: () => control!,
    turnOff: async (answer: Answer) => {
      answers.push(answer);
      await actRun(() => control!.revoke());
      await flush(10);
    },
    dismiss: async (answer: Answer) => {
      answers.push(answer);
      await actRun(() => control!.dismissEnded());
      await flush(10);
    },
    giveEverywhere: async (answer: Answer) => {
      answers.push(answer);
      await actRun(() => control!.grant("everywhere", "1"));
    },
    readAgain: async (answer: Answer) => {
      read = answer;
      await actRun(() => invalidateSharedQueries(client, ["session-admin-access"]));
    },
  };
}

test("an older server's answer doesn't count as off, and trying again on a new one does", async () => {
  const chat = await openChat(HERE);
  expect(chat.shield()).toBe("workspace");
  await chat.turnOff(older());
  expect(chat.shield()).toBe("workspace");
  expect(chat.control().state.canRevoke).toBe(true);
  expect(failure.mock.calls as unknown[]).toEqual([FAILED]);
  expect(success).not.toHaveBeenCalled();

  // A background read may reach the older server too.
  await chat.readAgain(older());
  expect(chat.shield()).toBe("workspace");

  await chat.turnOff(newer());
  expect(chat.shield()).toBeNull();
  expect(success).toHaveBeenCalledTimes(1);
  expect(failure).toHaveBeenCalledTimes(1);
  expect(chat.sent).toEqual([{ endedOnly: false }, { endedOnly: false }]);

  // Known to be off: the older server has nothing to hide any more.
  await chat.readAgain(older());
  expect(chat.shield()).toBeNull();
});

test("a new server's answer is taken as it is", async () => {
  const chat = await openChat(HERE);
  await chat.turnOff(newer());
  expect(chat.shield()).toBeNull();
  expect(success).toHaveBeenCalledTimes(1);
  expect(failure).not.toHaveBeenCalled();
});

test("with both on, an older server ends only the access it knows", async () => {
  const chat = await openChat({ ...HERE, ...ON });
  expect(chat.shield()).toBe("everywhere");
  await chat.turnOff(older());
  expect(chat.shield()).toBe("workspace");
  expect(failure.mock.calls as unknown[]).toEqual([FAILED]);
  expect(success).not.toHaveBeenCalled();
});

test("giving access everywhere through an older server doesn't forget the workspace's", async () => {
  const chat = await openChat(HERE);
  await chat.giveEverywhere(older({ ...ON, canRevoke: true }));
  expect(chat.shield()).toBe("everywhere");
  success.mockClear();
  await chat.turnOff(older());
  expect(chat.shield()).toBe("workspace");
  expect(failure.mock.calls as unknown[]).toEqual([FAILED]);
  expect(success).not.toHaveBeenCalled();
});

test("access that only an older server knows is turned off by it", async () => {
  const chat = await openChat(older({ ...ON, canRevoke: true }));
  await chat.turnOff(older());
  expect(chat.shield()).toBeNull();
  expect(success).toHaveBeenCalledTimes(1);
});

test("dismissing that access ended keeps the workspace's, without a failure", async () => {
  const chat = await openChat({ ...HERE, ended: { reach: "everywhere", endedAt: AT } });
  await chat.dismiss(older());
  expect(chat.sent).toEqual([{ endedOnly: true }]);
  expect(chat.shield()).toBe("workspace");
  expect(failure).not.toHaveBeenCalled();
  expect(success).not.toHaveBeenCalled();
});

test("a refusal still leaves it on and says so", async () => {
  const chat = await openChat(HERE);
  await chat.turnOff(Object.assign(new Error("not yours"), { status: 403 }));
  expect(chat.shield()).toBe("workspace");
  expect(failure.mock.calls[0]?.[0]).toBe("Couldn't turn off full access");
  expect(success).not.toHaveBeenCalled();
});
