import { expect, test } from "bun:test";

import { actRun, registerDom, renderComponent } from "../../../../test/render-hook";
import { SessionSecretsMenuBody } from "./session-secrets-panel";

registerDom();

test("Try again answers the click for as long as the secrets take to load", async () => {
  let reads = 0;
  let settle!: () => void;
  const view = await renderComponent(
    <SessionSecretsMenuBody
      presentation="dialog"
      vaults={null}
      policy={{ mode: "all" }}
      narrowedByParent={false}
      canEdit
      error={new Error("synthetic failure")}
      onRetry={() => {
        reads += 1;
        return new Promise<void>((resolve) => (settle = resolve));
      }}
      onPolicyChange={() => undefined}
    />,
  );
  const button = view.container.querySelector("button")!;
  expect(button.textContent).toBe("Try again");
  button.focus();
  await actRun(() => button.click());
  await actRun(() => button.click());
  expect(reads).toBe(1);
  await actRun(async () => new Promise((resolve) => setTimeout(resolve, 450)));
  expect(button.textContent).toBe("Trying again…");
  expect(button.getAttribute("aria-disabled")).toBe("true");
  await actRun(async () => settle());
  expect(button.textContent).toBe("Try again");
  expect(button.hasAttribute("aria-disabled")).toBe(false);
  expect(document.activeElement).toBe(button);
  expect(view.container.querySelector('[role="status"]')?.textContent).toBe("That didn't work.");
  await view.unmount();
});
