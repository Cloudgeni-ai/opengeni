import { afterAll, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import type { OwnResourceReachWorkspace } from "@opengeni/sdk";

GlobalRegistrator.register();
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
afterAll(() => GlobalRegistrator.unregister());

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const {
  machineTurnOffDescription,
  OwnWhereItWorksCard,
  OwnWhereItWorksSection,
  ownReachHasNothingToChoose,
} = await import("./own-where-it-works");

const personal: OwnResourceReachWorkspace = {
  workspaceId: "personal",
  name: "Personal",
  personal: true,
  current: false,
  on: true,
  alwaysOn: true,
  canChange: false,
};
const team: OwnResourceReachWorkspace = {
  workspaceId: "team",
  name: "Team",
  personal: false,
  current: true,
  on: false,
  alwaysOn: false,
  canChange: true,
};
const locked: OwnResourceReachWorkspace = {
  workspaceId: "locked",
  name: "Locked",
  personal: false,
  current: false,
  on: false,
  alwaysOn: false,
  canChange: false,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function reachClient(workspaces: OwnResourceReachWorkspace[] | Error) {
  return {
    getOwnResourceReach: mock(async (_workspaceId: string, resource: { resourceId: string }) => {
      if (workspaces instanceof Error) throw workspaces;
      return { resourceKind: "connection" as const, resourceId: resource.resourceId, workspaces };
    }),
    setOwnResourceReach: mock(
      async (
        workspaceId: string,
        request: { on: boolean },
      ): Promise<{ workspace: OwnResourceReachWorkspace }> => ({
        workspace: { ...team, workspaceId, on: request.on, current: false },
      }),
    ),
  };
}

async function render(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(node));
  await act(async () => {});
  return {
    container,
    switches: () => [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')],
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

const target = { workspaceId: "team", resourceKind: "connection" as const, resourceId: "login" };

test("lists each workspace with whether it works there, Personal first and fixed", async () => {
  const client = reachClient([personal, team, locked]);
  const view = await render(<OwnWhereItWorksSection client={client} {...target} name="Mail" />);
  expect(client.getOwnResourceReach).toHaveBeenCalledWith("team", {
    resourceKind: "connection",
    resourceId: "login",
  });
  expect(view.container.textContent).toContain("Where it works");
  expect(view.container.textContent).toContain("Only your own messages use it.");
  expect(view.container.textContent).toContain("Your Personal workspace. It always works here.");
  expect(view.container.textContent).toContain("This workspace");
  // A workspace where you can't add your own says so without hovering.
  expect(view.container.textContent).toContain("You can't add your own things here");
  const switches = view.switches();
  expect(switches.map((entry) => entry.getAttribute("aria-label"))).toEqual([
    "Use Mail in Personal",
    "Use Mail in Team",
    "Use Mail in Locked",
  ]);
  expect(switches.map((entry) => entry.getAttribute("aria-checked"))).toEqual([
    "true",
    "false",
    "false",
  ]);
  // Personal can't be turned off, and a workspace that doesn't let you add your own things says so.
  expect(switches[0]?.getAttribute("aria-disabled")).toBe("true");
  expect(switches[2]?.getAttribute("aria-disabled")).toBe("true");
  await act(async () => switches[0]?.click());
  await act(async () => switches[2]?.click());
  expect(client.setOwnResourceReach).not.toHaveBeenCalled();
  await view.unmount();
});

test("a switch moves at once and keeps the saved answer", async () => {
  const client = reachClient([personal, team]);
  const saved = deferred<{ workspace: OwnResourceReachWorkspace }>();
  client.setOwnResourceReach.mockImplementationOnce(() => saved.promise);
  const view = await render(<OwnWhereItWorksSection client={client} {...target} name="Mail" />);
  await act(async () => view.switches()[1]?.click());
  expect(client.setOwnResourceReach).toHaveBeenCalledWith("team", {
    resourceKind: "connection",
    resourceId: "login",
    on: true,
  });
  expect(view.switches()[1]?.getAttribute("aria-checked")).toBe("true");
  await act(async () => saved.resolve({ workspace: { ...team, on: true, current: false } }));
  expect(view.switches()[1]?.getAttribute("aria-checked")).toBe("true");
  // The page's own workspace is still named as this one.
  expect(view.container.textContent).toContain("This workspace");
  await view.unmount();
});

test("a failed change puts the switch back and says why", async () => {
  const client = reachClient([personal, team]);
  client.setOwnResourceReach.mockImplementationOnce(async () => {
    throw new Error("Not allowed here");
  });
  const view = await render(<OwnWhereItWorksSection client={client} {...target} name="Mail" />);
  await act(async () => view.switches()[1]?.click());
  expect(view.switches()[1]?.getAttribute("aria-checked")).toBe("false");
  expect(view.container.textContent).toContain("Not allowed here");
  await view.unmount();
});

test("shows nothing for something that isn't yours, or with nothing to choose", async () => {
  const notYours = Object.assign(new Error("Not found"), { status: 404 });
  const absent = await render(
    <OwnWhereItWorksSection client={reachClient(notYours)} {...target} name="Mail" />,
  );
  expect(absent.container.innerHTML).toBe("");
  await absent.unmount();
  const onlyPersonal = await render(
    <OwnWhereItWorksCard client={reachClient([personal])} {...target} name="Mail" />,
  );
  expect(onlyPersonal.container.innerHTML).toBe("");
  await onlyPersonal.unmount();
  expect(ownReachHasNothingToChoose([personal])).toBe(true);
  // A machine can be turned off in Personal, so even alone there is a choice.
  expect(ownReachHasNothingToChoose([{ ...personal, alwaysOn: false, canChange: true }])).toBe(
    false,
  );
});

test("loads with placeholders, and a failed load can be tried again", async () => {
  const client = reachClient([personal, team]);
  const first = deferred<never>();
  client.getOwnResourceReach.mockImplementationOnce(() => first.promise);
  const view = await render(<OwnWhereItWorksCard client={client} {...target} name="Machine" />);
  expect(view.container.querySelector('[aria-busy="true"]')).not.toBeNull();
  await act(async () => first.reject(new Error("Service unavailable")));
  expect(view.container.textContent).toContain("Couldn't load where it works");
  const retry = [...view.container.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  );
  await act(async () => retry?.click());
  await act(async () => {});
  expect(view.container.querySelector("[data-own-where-it-works] h2")?.textContent).toBe(
    "Where it works",
  );
  expect(view.switches()).toHaveLength(2);
  await view.unmount();
});

const machineTarget = {
  workspaceId: "team",
  resourceKind: "connected_machine" as const,
  resourceId: "machine",
};
const machineOn: OwnResourceReachWorkspace = { ...team, on: true };
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const dialogButton = (label: string) =>
  [...(dialog()?.querySelectorAll("button") ?? [])].find((each) => each.textContent === label);

test("turning a machine off first says how many chats lose it, and Cancel keeps it on", async () => {
  // The page's rows may be old: what counts is read when the switch is used.
  const client = reachClient([{ ...machineOn, chatsUsingIt: { count: 3, working: 1 } }]);
  const view = await render(
    <OwnWhereItWorksCard
      client={client}
      {...machineTarget}
      initialWorkspaces={[{ ...machineOn, chatsUsingIt: { count: 0, working: 0 } }]}
      name="Laptop"
    />,
  );
  await act(async () => view.switches()[0]?.click());
  expect(client.setOwnResourceReach).not.toHaveBeenCalled();
  expect(dialog()?.textContent).toContain("Turn off Laptop in Team?");
  expect(dialog()?.textContent).toContain("3 chats there lose it.");
  expect(dialog()?.textContent).toContain("1 of them is working on it right now");
  await act(async () => dialogButton("Cancel")?.click());
  expect(client.setOwnResourceReach).not.toHaveBeenCalled();
  expect(view.switches()[0]?.getAttribute("aria-checked")).toBe("true");

  await act(async () => view.switches()[0]?.click());
  await act(async () => dialogButton("Turn off")?.click());
  expect(client.setOwnResourceReach).toHaveBeenCalledTimes(1);
  expect(client.setOwnResourceReach).toHaveBeenCalledWith("team", {
    resourceKind: "connected_machine",
    resourceId: "machine",
    on: false,
  });
  expect(dialog()).toBeNull();
  expect(view.switches()[0]?.getAttribute("aria-checked")).toBe("false");
  await view.unmount();
});

test("a machine no chat uses turns off at once, and turning on never asks", async () => {
  const client = reachClient([{ ...machineOn, chatsUsingIt: { count: 0, working: 0 } }]);
  const view = await render(
    <OwnWhereItWorksCard client={client} {...machineTarget} name="Laptop" />,
  );
  await act(async () => view.switches()[0]?.click());
  expect(dialog()).toBeNull();
  expect(client.setOwnResourceReach).toHaveBeenCalledTimes(1);
  await act(async () => view.switches()[0]?.click());
  expect(dialog()).toBeNull();
  expect(client.setOwnResourceReach).toHaveBeenLastCalledWith("team", {
    resourceKind: "connected_machine",
    resourceId: "machine",
    on: true,
  });
  await view.unmount();
});

test("when the chats can't be counted, turning off stays possible and says so", async () => {
  const client = reachClient([machineOn]);
  const view = await render(
    <OwnWhereItWorksCard client={client} {...machineTarget} name="Laptop" />,
  );
  client.getOwnResourceReach.mockImplementationOnce(async () => {
    throw new Error("offline");
  });
  await act(async () => view.switches()[0]?.click());
  expect(dialog()?.textContent).toContain("We couldn't check which chats use it there.");
  await act(async () => dialogButton("Turn off")?.click());
  expect(client.setOwnResourceReach).toHaveBeenCalledTimes(1);
  await view.unmount();
});

test("turning a login off never asks", async () => {
  const client = reachClient([personal, { ...team, on: true }]);
  const view = await render(<OwnWhereItWorksSection client={client} {...target} name="Mail" />);
  await act(async () => view.switches()[1]?.click());
  expect(dialog()).toBeNull();
  expect(client.setOwnResourceReach).toHaveBeenCalledTimes(1);
  await view.unmount();
});

test.each([
  [{ count: 1, working: 0 }, "1 chat there loses it. It isn't working on it right now."],
  [{ count: 1, working: 1 }, "1 chat there loses it. It is working on it right now"],
  [{ count: 2, working: 0 }, "2 chats there lose it. None of them is working on it right now."],
  [{ count: 4, working: 2 }, "4 chats there lose it. 2 of them are working on it right now"],
])("says what stops: %j", (chats, text) => {
  expect(machineTurnOffDescription(chats)).toStartWith(text);
});
