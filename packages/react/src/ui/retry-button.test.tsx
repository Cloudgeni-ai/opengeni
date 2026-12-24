import { expect, jest, test } from "bun:test";
import { useState } from "react";

import { actRun, registerDom, renderComponent } from "../../test/render-hook";
import type { LoadFailure } from "./load-failure";
import { RetryButton, RetryLink } from "./retry-button";

registerDom({ clock: "virtual" });

const advance = (ms: number) => actRun(async () => void jest.advanceTimersByTime(ms));

test("Try again answers the click at once, runs once at a time and offers another try", async () => {
  let reads = 0;
  let fail!: () => void;
  const view = await renderComponent(
    <RetryButton
      onRetry={() => {
        reads += 1;
        return new Promise((_resolve, reject) => {
          fail = () => reject(new Error("still down"));
        });
      }}
    />,
  );
  const button = view.container.querySelector("button")!;
  const status = view.container.querySelector('[role="status"]')!;
  expect(button.textContent).toBe("Try again");
  expect(status.textContent).toBe("");

  await actRun(() => button.click());
  expect(button.textContent).toBe("Trying again…");
  expect(button.getAttribute("aria-disabled")).toBe("true");
  // Not disabled, so keyboard focus stays on it.
  expect(button.disabled).toBe(false);
  await actRun(() => button.click());
  expect(reads).toBe(1);

  // Busy for as long as the read takes.
  await advance(5_000);
  expect(button.textContent).toBe("Trying again…");
  await actRun(() => fail());
  expect(button.textContent).toBe("Try again");
  expect(button.getAttribute("aria-disabled")).toBeNull();
  expect(status.textContent).toBe("That didn't work.");

  // An instant failure still shows that the click worked.
  await actRun(() => button.click());
  await actRun(() => fail());
  expect(reads).toBe(2);
  expect(button.textContent).toBe("Trying again…");
  expect(status.textContent).toBe("");
  await advance(500);
  expect(button.textContent).toBe("Try again");
  await view.unmount();
});

test("a retry that works leaves with the failure it was for", async () => {
  function Page() {
    const [failed, setFailed] = useState(true);
    return failed ? (
      <p>
        Couldn't load. <RetryLink onRetry={async () => setFailed(false)} />
      </p>
    ) : (
      <p>Loaded</p>
    );
  }
  const view = await renderComponent(<Page />);
  await actRun(() => view.container.querySelector("button")!.click());
  expect(view.container.textContent).toBe("Loaded");
  await advance(500);
  expect(view.container.textContent).toBe("Loaded");
  await view.unmount();
});

test("a retry link with its own label shows the same busy state", async () => {
  const view = await renderComponent(<RetryLink onRetry={() => undefined}>Retry</RetryLink>);
  const link = view.container.querySelector("button")!;
  expect(link.textContent).toBe("Retry");
  await actRun(() => link.click());
  expect(link.textContent).toBe("Trying again…");
  await advance(500);
  expect(link.textContent).toBe("Retry");
  await view.unmount();
});

test("a host's retry that returns nothing still fits LoadFailure", () => {
  const props: Parameters<typeof LoadFailure>[0] = {
    title: "Couldn't load",
    error: null,
    onRetry: (): void => {},
  };
  expect(props.onRetry()).toBeUndefined();
});
