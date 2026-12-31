import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { ArtifactButton } from "../src/components/artifacts/artifact-chrome";
import { DecisionButton } from "../src/components/decision-card";
import { InteractionInterventionBanner } from "../src/components/interaction-intervention-banner";
import { IconAction } from "../src/components/session-chrome/queue-panel";
import { TooltipProvider } from "../src/components/tooltip";
import {
  DropdownMenu as RealtimeMenu,
  DropdownMenuContent as RealtimeMenuContent,
  DropdownMenuItem as RealtimeMenuItem,
  DropdownMenuTrigger as RealtimeMenuTrigger,
} from "../src/realtime/dropdown-menu";
import { Button } from "../src/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "../src/ui/dropdown-menu";
import { translateLikeAPageTranslator } from "./translate-like-a-page-translator";

// Something outside React can replace a control's bare text with its own
// elements. React then inserts a new icon before, or removes, a text node that
// is no longer there and the page crashes. The shared controls give text its
// own element. These tests simulate that outside change.

beforeAll(() => {
  GlobalRegistrator.register();
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => GlobalRegistrator.unregister());

const Idle = () => <svg data-icon="idle" />;
const Spinner = () => <svg data-icon="busy" />;
const icon = (busy: boolean) => (busy ? <Spinner /> : <Idle />);

async function mount(view: (busy: boolean) => ReactNode, selector: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const errors: unknown[] = [];
  const root = createRoot(host, {
    onUncaughtError: (error) => errors.push(error),
    onCaughtError: (error) => errors.push(error),
  });
  const show = (busy: boolean) => act(async () => root.render(view(busy)));
  await show(false);
  const control = () => document.querySelector<HTMLElement>(selector)!;
  return {
    control,
    errors,
    show,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

/** Idle to busy and back, after its text was replaced from outside. */
async function survivesTranslation(
  view: (busy: boolean) => ReactNode,
  selector: string,
  names: { idle: string; busy: string },
) {
  const mounted = await mount(view, selector);
  expect(mounted.control().textContent).toBe(names.idle);
  const element = mounted.control();
  translateLikeAPageTranslator(element);
  await mounted.show(true);
  expect(mounted.errors).toEqual([]);
  expect(mounted.control()).toBe(element);
  expect(element.querySelectorAll('[data-icon="busy"], .animate-og-tw-spin')).toHaveLength(1);
  expect(element.querySelector('[data-icon="idle"]')).toBeNull();
  await mounted.show(false);
  expect(mounted.errors).toEqual([]);
  expect(element.querySelector('[data-icon="busy"], .animate-og-tw-spin')).toBeNull();
  expect(element.textContent).toBe(names.idle);
  await mounted.unmount();
}

const save = { idle: "Save", busy: "Save" };

describe("a control whose text was replaced from outside keeps working when its icon changes", () => {
  test("Button", () =>
    survivesTranslation(
      (busy) => (
        <Button>
          {icon(busy)}
          Save
        </Button>
      ),
      "button",
      save,
    ));

  test("Button that only shows an icon while busy", () =>
    survivesTranslation(
      (busy) => (
        <Button>
          {busy ? <Spinner /> : null}
          Save
        </Button>
      ),
      "button",
      save,
    ));

  test("Button with its content in a fragment", () =>
    survivesTranslation(
      (busy) => (
        <Button>
          <>
            {icon(busy)}
            Save
          </>
        </Button>
      ),
      "button",
      save,
    ));

  test("Button that drops its text while busy", () =>
    survivesTranslation(
      (busy) => (
        <Button>
          {icon(busy)}
          {busy ? null : "Save"}
        </Button>
      ),
      "button",
      save,
    ));

  test("Button around a link", () =>
    survivesTranslation(
      (busy) => (
        <Button asChild>
          <a href="/somewhere">
            {icon(busy)}
            Save
          </a>
        </Button>
      ),
      "a",
      save,
    ));

  test("ArtifactButton", () =>
    survivesTranslation(
      (busy) => (
        <ArtifactButton>
          {icon(busy)}
          Save
        </ArtifactButton>
      ),
      "button",
      save,
    ));

  test("DecisionButton with a plain label", () =>
    survivesTranslation(
      (busy) => <DecisionButton busy={busy}>Save</DecisionButton>,
      "button",
      save,
    ));

  test("DecisionButton with an icon and a label", () =>
    survivesTranslation(
      (busy) => (
        <DecisionButton busy={busy}>
          {busy ? null : <Idle />}
          Save
        </DecisionButton>
      ),
      "button",
      save,
    ));

  test("menu item", () =>
    survivesTranslation(
      (busy) => (
        <DropdownMenu open>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>
              {icon(busy)}
              Save
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
      '[role="menuitem"]',
      save,
    ));

  test("menu item around a link", () =>
    survivesTranslation(
      (busy) => (
        <DropdownMenu open>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem asChild>
              <a href="/somewhere">
                {icon(busy)}
                Save
              </a>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
      '[role="menuitem"]',
      save,
    ));

  test("checkbox menu item", () =>
    survivesTranslation(
      (busy) => (
        <DropdownMenu open>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuCheckboxItem>
              {icon(busy)}
              Save
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
      '[role="menuitemcheckbox"]',
      save,
    ));

  test("radio menu item", () =>
    survivesTranslation(
      (busy) => (
        <DropdownMenu open>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuRadioGroup value="a">
              <DropdownMenuRadioItem value="a">
                {icon(busy)}
                Save
              </DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
      '[role="menuitemradio"]',
      save,
    ));

  test("realtime menu item", () =>
    survivesTranslation(
      (busy) => (
        <RealtimeMenu open>
          <RealtimeMenuTrigger>Open</RealtimeMenuTrigger>
          <RealtimeMenuContent>
            <RealtimeMenuItem>
              {icon(busy)}
              Save
            </RealtimeMenuItem>
          </RealtimeMenuContent>
        </RealtimeMenu>
      ),
      '[role="menuitem"]',
      save,
    ));
});

describe("the label's element changes nothing else", () => {
  const html = async (node: ReactNode, selector = "button") => {
    const mounted = await mount(() => node, selector);
    const result = mounted.control().innerHTML;
    await mounted.unmount();
    return result;
  };

  test("text on its own and icon-only controls keep their markup", async () => {
    expect(await html(<Button>Save</Button>)).toBe("Save");
    expect(
      await html(
        <Button size="icon" aria-label="Save">
          <Idle />
        </Button>,
      ),
    ).toBe('<svg data-icon="idle"></svg>');
    expect(
      await html(
        <Button asChild>
          <a href="/somewhere">Save</a>
        </Button>,
        "a",
      ),
    ).toBe("Save");
  });

  test("adjacent text stays one label, so a flex gap can't split it", async () => {
    const count = 3;
    const nothing = null;
    expect(
      await html(
        <Button>
          <Idle />
          Show {count} {nothing}
          more
        </Button>,
      ),
    ).toBe('<svg data-icon="idle"></svg><span>Show 3 more</span>');
  });

  test("a space between elements stays bare", async () => {
    expect(
      await html(
        <Button>
          <b>1</b> <b>2</b>
        </Button>,
      ),
    ).toBe("<b>1</b> <b>2</b>");
  });

  test("an element beside changing text keeps its place and state", async () => {
    const mounted = await mount(
      (busy) => (
        <Button>
          {busy ? "Saving" : null}
          <input />
          {busy ? null : "Save"}
        </Button>
      ),
      "button",
    );
    const input = mounted.control().querySelector("input");
    await mounted.show(true);
    expect(mounted.control().querySelector("input")).toBe(input);
    expect(mounted.control().textContent).toBe("Saving");
    await mounted.unmount();
  });
});

test("a button outside the shared controls: Done on a browser question", () =>
  survivesTranslation(
    (busy) => (
      <InteractionInterventionBanner
        interventions={
          [
            { id: "intervention", kind: "manual_login", targetId: "browser", reason: "Sign in" },
          ] as never
        }
        mutating={busy}
        onResolve={() => {}}
      />
    ),
    "button:has(svg)",
    { idle: "Done", busy: "Done" },
  ));

test("a button outside the shared controls: Steer on a queued message", () =>
  survivesTranslation(
    (busy) => (
      <TooltipProvider>
        <IconAction label="Steer" text="Steer" tip="Steer" onClick={() => {}} disabled={busy}>
          {icon(busy)}
        </IconAction>
      </TooltipProvider>
    ),
    "button",
    { idle: "Steer", busy: "Steer" },
  ));
