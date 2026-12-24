import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const workspaceId = "workspace-1";
type Preview = { idleDays: number; chats: number; more: boolean };
let settings: Record<string, unknown> = {};
let sessionArchive: object | undefined;
let preview: (days: number) => Promise<Preview>;
const saved: unknown[] = [];
let refuse = false;
const context = () => ({
  workspaces: [{ id: workspaceId, settings }],
  clientConfig: { sessionArchive },
  client: { previewSessionArchive: async (_id: string, days: number) => await preview(days) },
  captureWorkspaceInvocation: () => 1,
  ownsWorkspaceInvocation: () => true,
  updateWorkspaceSettings: async (_id: string, patch: { sessionArchiveIdleDays: unknown }) => {
    if (refuse) return null;
    saved.push(patch.sessionArchiveIdleDays);
    settings = { ...settings, ...patch };
    return { id: workspaceId, settings };
  },
});
mock.module("@opengeni/react/app/app-context", () => ({ useAppContext: context }));
mock.module("@opengeni/react/ui/select-menu", () => ({
  SelectMenu: (props: {
    value: string;
    disabled?: boolean;
    options: { value: string; label: string; meta?: string }[];
    onValueChange: (value: string) => void;
  }) => (
    <div data-value={props.value} aria-disabled={props.disabled}>
      {props.options.map((option) => (
        <button
          key={option.value}
          type="button"
          data-option={option.value}
          onClick={() => props.onValueChange(option.value)}
        >
          {[option.label, option.meta].filter(Boolean).join(" · ")}
        </button>
      ))}
    </div>
  ),
}));
mock.module("sonner", () => ({
  toast: Object.assign(() => 0, { error: () => 0, success: () => 0 }),
}));
const { AutoArchiveRow } = await import("./auto-archive-row");

let container: HTMLElement;
let root: Root;
beforeAll(() => {
  GlobalRegistrator.register();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(async () => {
  mock.restore();
  await GlobalRegistrator.unregister();
});
beforeEach(() => {
  settings = {};
  sessionArchive = { enabled: true, idleDays: 14, maxIdleDays: 60 };
  preview = async (idleDays) => ({ idleDays, chats: 0, more: false });
  saved.length = 0;
  refuse = false;
});

async function withRow(run: () => Promise<void>, canManage = true) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  try {
    await render(canManage);
    await run();
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}
const render = async (canManage = true) =>
  await act(async () =>
    root.render(<AutoArchiveRow workspaceId={workspaceId} canManage={canManage} />),
  );
const options = () =>
  [...container.querySelectorAll("[data-option]")].map((option) => option.textContent);
const value = () => container.querySelector("[data-value]")!.getAttribute("data-value");
const choose = async (option: string) => {
  await act(async () =>
    container.querySelector<HTMLButtonElement>(`[data-option="${option}"]`)!.click(),
  );
  await render();
};
const press = async (label: string) => {
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === label,
  )!;
  await act(async () => button.click());
  await render();
};

test("offers the standard and times up to the longest allowed, never Never", async () => {
  await withRow(async () => {
    expect(options()).toEqual([
      "1 day",
      "3 days",
      "7 days",
      "14 days · Standard",
      "30 days",
      "60 days · Longest",
    ]);
    expect(value()).toBe("standard");
    expect(container.textContent).toContain("The longest is 60 days.");
  });
});

test("someone who can't change the workspace sees the time but can't choose", async () => {
  await withRow(async () => {
    expect(value()).toBe("standard");
    expect(container.querySelector("[data-value]")!.getAttribute("aria-disabled")).toBe("true");
  }, false);
});

test("without a maximum of its own the deployment offers its standard and shorter", async () => {
  sessionArchive = { enabled: true, idleDays: 14, maxIdleDays: 14 };
  await withRow(async () => {
    expect(options()).toEqual(["1 day", "3 days", "7 days", "14 days · Standard"]);
    expect(value()).toBe("standard");
    expect(container.textContent).toContain("The longest is 14 days.");
  });
});

test("a longer time, or a shorter one that archives nothing, saves at once", async () => {
  await withRow(async () => {
    await choose("60");
    expect(saved).toEqual([60]);
    expect(value()).toBe("60");
    await choose("standard");
    expect(saved).toEqual([60, null]);
  });
});

test("a shorter time says how many chats it archives, and waits for Save", async () => {
  preview = async (idleDays) => ({ idleDays, chats: 12, more: false });
  await withRow(async () => {
    await choose("7");
    expect(container.textContent).toContain(
      "12 chats will be archived soon. You can restore them.",
    );
    expect(saved).toEqual([]);
    await press("Cancel");
    expect(value()).toBe("standard");
    await choose("3");
    await press("Save");
    expect(saved).toEqual([3]);
    expect(container.textContent).not.toContain("will be archived soon");
  });
});

test("when the chats can't be counted it says older chats are archived", async () => {
  preview = async () => {
    throw new Error("offline");
  };
  await withRow(async () => {
    await choose("7");
    expect(container.textContent).toContain(
      "Chats idle longer than this will be archived soon. You can restore them.",
    );
  });
});

test("a count that answers after another choice changes nothing", async () => {
  const answers: Array<(preview: Preview) => void> = [];
  preview = (idleDays) =>
    new Promise((resolve) => answers.push((answer) => resolve({ ...answer, idleDays })));
  await withRow(async () => {
    await choose("7");
    // Until the chats are counted, the row says the choice isn't saved.
    expect(value()).toBe("7");
    expect(container.querySelector('[role="status"]')?.textContent).toStartWith("Not saved yet.");
    await choose("standard");
    expect(container.querySelector('[role="status"]')).toBeNull();
    await act(async () => answers[0]!({ idleDays: 7, chats: 0, more: false }));
    expect(saved).toEqual([]);
    expect(value()).toBe("standard");
  });
});

test("Save counts even when the person leaves the page at once, and a failed one stays to retry", async () => {
  preview = async (idleDays) => ({ idleDays, chats: 12, more: false });
  await withRow(async () => {
    await choose("7");
    refuse = true;
    await press("Save");
    expect(value()).toBe("7");
    expect(container.textContent).toContain("12 chats will be archived soon.");
    refuse = false;
    const save = [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!;
    await act(async () => {
      save.click();
      root.unmount();
    });
    root = createRoot(container);
    await render();
    expect(value()).toBe("7");
  });
  expect(saved).toEqual([7]);
});

test("a stored time above a lowered maximum shows the maximum that applies", async () => {
  settings = { sessionArchiveIdleDays: 365 };
  await withRow(async () => expect(value()).toBe("60"));
});

test("hidden where idle chats are never archived or an older server allows no choice", async () => {
  for (const reported of [undefined, { enabled: true, idleDays: 14 }]) {
    sessionArchive = reported;
    await withRow(async () => expect(container.textContent).toBe(""));
  }
});
