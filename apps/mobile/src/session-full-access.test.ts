import { afterEach, expect, mock, test } from "bun:test";
import type { SessionAdminAccess } from "@opengeni/sdk";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { registerDom, renderHook } from "../../../packages/react/test/render-hook";

mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);
registerDom();

const { useSessionFullAccess } = await import("./session-full-access");
const { activeSessionAccess } = await import("@opengeni/react/session-admin-access-model");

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
const unmounts: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const unmount of unmounts.splice(0)) await unmount();
});

async function openChat(first: SessionAdminAccess) {
  let read = first;
  const answers: Answer[] = [];
  const sent: unknown[] = [];
  let held: Promise<void> | undefined;
  const answer = async () => {
    await held;
    const next = answers.shift();
    if (!next) throw new Error("no answer prepared");
    if (next instanceof Error) throw next;
    return next;
  };
  // A new client object makes the phone read again, as signing in again does.
  const client = () =>
    ({
      getSessionAdminAccess: async () => read,
      grantSessionAdminAccess: answer,
      revokeSessionAdminAccess: async (_workspace: string, _session: string, options: unknown) => {
        sent.push(options);
        return await answer();
      },
    }) as unknown as Parameters<typeof useSessionFullAccess>[0];
  const hook = await renderHook(
    (props: { client: ReturnType<typeof client> }) => useSessionFullAccess(props.client, "w", "s"),
    { client: client() },
  );
  unmounts.push(hook.unmount);
  const send = async (next: Answer, run: () => Promise<boolean>) => {
    answers.push(next);
    let done: boolean | undefined;
    await React.act(async () => {
      done = await run();
    });
    return done;
  };
  return {
    sent,
    reach: () => {
      const access = hook.result.current;
      return access ? (activeSessionAccess(access.state)?.reach ?? null) : null;
    },
    // False shows "Couldn't turn off full access. Try again in a moment."
    turnOff: (next: Answer) => send(next, () => hook.result.current!.revoke()),
    dismiss: (next: Answer) => send(next, () => hook.result.current!.dismissEnded()),
    // A read finishes while a change is still on its way.
    duringRead: async (
      change: "turnOff" | "giveEverywhere",
      next: Answer,
      readFirst: SessionAdminAccess,
    ) => {
      let done: boolean | undefined;
      let release = () => {};
      held = new Promise<void>((resolve) => (release = resolve));
      answers.push(next);
      await React.act(async () => {
        const access = hook.result.current!;
        const run = change === "turnOff" ? access.revoke() : access.grant("everywhere", "1");
        void run.then((value) => (done = value));
      });
      read = readFirst;
      await hook.rerender({ client: client() });
      await React.act(async () => release());
      return done;
    },
    giveEverywhere: (next: Answer) =>
      send(next, () => hook.result.current!.grant("everywhere", "1")),
    readAgain: async (next: SessionAdminAccess) => {
      read = next;
      await hook.rerender({ client: client() });
    },
  };
}

test("an older server's answer doesn't count as off, and trying again on a new one does", async () => {
  const chat = await openChat(HERE);
  expect(chat.reach()).toBe("workspace");
  expect(await chat.turnOff(older())).toBe(false);
  expect(chat.reach()).toBe("workspace");
  // A background read may reach the older server too.
  await chat.readAgain(older());
  expect(chat.reach()).toBe("workspace");
  expect(await chat.turnOff(newer())).toBe(true);
  expect(chat.reach()).toBeNull();
  expect(chat.sent).toEqual([{ endedOnly: false }, { endedOnly: false }]);
  await chat.readAgain(older());
  expect(chat.reach()).toBeNull();
});

test("a read that finishes while a change is on its way counts", async () => {
  const everywhere = older({ ...ON, canRevoke: true });
  const off = await openChat(everywhere);
  expect(await off.duringRead("turnOff", older(), HERE)).toBe(false);
  expect(off.reach()).toBe("workspace");
  const given = await openChat(everywhere);
  expect(await given.duringRead("giveEverywhere", everywhere, HERE)).toBe(true);
  expect(await given.turnOff(older())).toBe(false);
  expect(given.reach()).toBe("workspace");
});

test("a new server's answer is taken as it is", async () => {
  const chat = await openChat(HERE);
  expect(await chat.turnOff(newer())).toBe(true);
  expect(chat.reach()).toBeNull();
});

test("with both on, an older server ends only the access it knows", async () => {
  const chat = await openChat({ ...HERE, ...ON });
  expect(chat.reach()).toBe("everywhere");
  expect(await chat.turnOff(older())).toBe(false);
  expect(chat.reach()).toBe("workspace");
});

test("giving access everywhere through an older server doesn't forget the workspace's", async () => {
  const chat = await openChat(HERE);
  expect(await chat.giveEverywhere(older({ ...ON, canRevoke: true }))).toBe(true);
  expect(chat.reach()).toBe("everywhere");
  expect(await chat.turnOff(older())).toBe(false);
  expect(chat.reach()).toBe("workspace");
});

test("dismissing that access ended keeps the workspace's, without a failure", async () => {
  const chat = await openChat({ ...HERE, ended: { reach: "everywhere", endedAt: AT } });
  expect(await chat.dismiss(older())).toBe(true);
  expect(chat.sent).toEqual([{ endedOnly: true }]);
  expect(chat.reach()).toBe("workspace");
});

test("a refusal still leaves it on and says so", async () => {
  const chat = await openChat(HERE);
  expect(await chat.turnOff(Object.assign(new Error("no"), { status: 403 }))).toBe(false);
  expect(chat.reach()).toBe("workspace");
});
