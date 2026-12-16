import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { OpenGeniApiError } from "@opengeni/sdk/browser";
import { act } from "react";
import { createRoot } from "react-dom/client";

const organizationId = "33333333-3333-4333-8333-333333333333";
const reference = "386126c7-51c0-448e-9c5a-56fbec012f9f";

function apiError(status: number, message: string): OpenGeniApiError {
  return new OpenGeniApiError(
    status,
    JSON.stringify({ error: { message, requestId: reference } }),
    {
      mutation: true,
    },
  );
}

let saveFailure: unknown = null;
let unbilledSetting: "ignore" | "list_price" | undefined = "ignore";
const saves: Record<string, unknown>[] = [];
function settings(unbilled: "ignore" | "list_price" | undefined) {
  return {
    organizationId,
    defaultVisibility: "workspace",
    personalWorkspaces: true,
    personalWorkspaceMonthlyCredits: null,
    ...(unbilled === undefined ? {} : { personalWorkspaceUnbilledUsage: unbilled }),
    adminsSeePrivateSchedules: true,
    limits: {
      onlyMeAllowed: true,
      defaultVisibilityLocked: false,
      adminsSeePrivateSchedulesLocked: false,
    },
    updatedAt: null,
  };
}
const client = {
  getOrganizationPrivacySettings: async () => settings(unbilledSetting),
  updateOrganizationPrivacySettings: async (
    _organizationId: string,
    request: Record<string, unknown>,
  ) => {
    saves.push(request);
    if (saveFailure) throw saveFailure;
    return settings(
      (request.personalWorkspaceUnbilledUsage as "ignore" | "list_price" | undefined) ??
        unbilledSetting,
    );
  },
};

mock.module("@opengeni/react/app/app-context", () => ({
  useAppContext: () => ({ client }),
}));

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});

afterAll(() => {
  mock.restore();
  GlobalRegistrator.unregister();
});

const { PersonalWorkspaceLimitSection, personalLimitErrorText } =
  await import("./personal-workspace-limit-section");

async function renderSection() {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<PersonalWorkspaceLimitSection organizationId={organizationId} />);
  });
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

async function setLimitAndSave(): Promise<string> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<PersonalWorkspaceLimitSection organizationId={organizationId} />);
  });
  const input = container.querySelector<HTMLInputElement>(
    'input[name="personal-workspace-monthly-limit"]',
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!.call(input, "10");
    // Call React's own change handler, as the other settings tests do.
    const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"))!;
    (
      input as unknown as Record<
        string,
        { onChange: (event: { target: HTMLInputElement }) => void }
      >
    )[propsKey]!.onChange({ target: input });
  });
  const button = [...container.querySelectorAll("button")].find(
    (candidate) => candidate.textContent === "Set limit",
  )!;
  await act(async () => {
    button.click();
  });
  const alert = container.querySelector('[role="alert"]')?.textContent ?? "";
  await act(async () => root.unmount());
  container.remove();
  return alert;
}

describe("Personal workspaces monthly limit", () => {
  test("counting usage not paid with credits is a switch that saves at once", async () => {
    saveFailure = null;
    unbilledSetting = "ignore";
    saves.length = 0;
    const rendered = await renderSection();
    try {
      expect(rendered.container.textContent).toContain(
        "Their own model plans and keys don't count.",
      );
      const toggle = rendered.container.querySelector<HTMLButtonElement>('[role="switch"]')!;
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      await act(async () => {
        toggle.click();
      });
      expect(saves).toEqual([{ personalWorkspaceUnbilledUsage: "list_price" }]);
      expect(
        rendered.container.querySelector('[role="switch"]')!.getAttribute("aria-checked"),
      ).toBe("true");
      expect(rendered.container.textContent).toContain("including usage not paid with credits");
    } finally {
      await rendered.unmount();
    }
  });

  test("a server that doesn't report the setting shows no switch", async () => {
    saveFailure = null;
    unbilledSetting = undefined;
    const rendered = await renderSection();
    try {
      expect(rendered.container.querySelector('[role="switch"]')).toBeNull();
      expect(rendered.container.textContent).not.toContain("Count usage not paid with credits");
    } finally {
      unbilledSetting = "ignore";
      await rendered.unmount();
    }
  });

  test("a server with usage allowances off says what to do, not the raw API error", async () => {
    saveFailure = apiError(
      409,
      "Usage allowance changes are not enabled. Upgrade every API and worker before enabling usage allowances.",
    );
    const alert = await setLimitAndSave();
    expect(alert).toBe(
      "Monthly limits aren't turned on for this deployment yet. Ask whoever runs it to turn them on.",
    );
    expect(alert).not.toContain("API 409");
    expect(alert).not.toContain(reference);
  });

  test("other refusals are plain sentences too", () => {
    expect(personalLimitErrorText(apiError(403, "missing permission: account:admin"))).toBe(
      "Only organization owners and admins can change this limit.",
    );
    const conflict = personalLimitErrorText(
      apiError(409, "Allowance version or operation conflicts"),
    );
    expect(conflict).not.toMatch(/^API \d{3}/u);
    const failure = personalLimitErrorText(apiError(500, "boom"));
    expect(failure).not.toMatch(/API 500/u);
  });
});
