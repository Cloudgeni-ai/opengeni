import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { registerDom, renderComponent } from "./render-hook";
import { ThisComputerCard } from "../src/this-computer";

registerDom();
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

const WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142.0 Safari/537.36";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/142.0";

function useAgent(userAgent: string) {
  Object.defineProperty(navigator, "userAgent", { value: userAgent, configurable: true });
}

afterEach(() => {
  sessionStorage.clear();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
});

function card(stepKey?: string, url = "/desktop/download/windows") {
  return (
    <ThisComputerCard
      productName="Acme"
      machines={[]}
      downloads={[{ label: "Download Acme for Windows", url }]}
      openAppUrl="acme://open/chat"
      stepKey={stepKey ?? null}
    />
  );
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((node) => node.textContent === text);
  if (!found) throw new Error(`missing button ${text}`);
  return found;
}

function link(container: HTMLElement, text: string): HTMLAnchorElement {
  const found = [...container.querySelectorAll("a")].find((node) => node.textContent === text);
  if (!found) throw new Error(`missing link ${text}`);
  return found;
}

test("a computer's browser gets the app one step at a time, each with one button", async () => {
  useAgent(WINDOWS);
  const r = await renderComponent(card());
  const text = () => r.container.textContent ?? "";
  // Why first, in the person's terms, then step 1 with only the download.
  expect(text()).toContain("From Acme in the browser, agents can't reach the files and programs");
  expect(text()).toContain("Step 1\u00a0of 3");
  expect(text()).not.toContain("Open this chat in the app");
  expect(text()).not.toContain("Back");
  const download = link(r.container, "Download Acme for Windows");
  download.addEventListener("click", (event) => event.preventDefault());
  await act(async () => download.click());

  // Step 2 says where the file is and what Windows asks, with one button on.
  expect(text()).toContain("Step 2\u00a0of 3");
  expect(text()).toContain("Downloads folder");
  expect(text()).toContain("“Windows protected your PC”, choose “More info” and then “Run anyway”");
  expect(r.container.querySelector('a[href="/desktop/download/windows"]')).toBeNull();
  await act(async () => button(r.container, "It's installed").click());

  // Step 3 opens this chat in the app, and says what to answer there.
  expect(text()).toContain("Step 3\u00a0of 3");
  expect(link(r.container, "Open this chat in the app").getAttribute("href")).toBe(
    "acme://open/chat",
  );
  expect(text()).toContain("choose “Turn on” in the box there");
  expect(text()).toContain("moves on by itself");

  // Each step goes back one.
  await act(async () => button(r.container, "Back").click());
  expect(text()).toContain("Step 2\u00a0of 3");
  await act(async () => button(r.container, "Back").click());
  expect(text()).toContain("Step 1\u00a0of 3");
  await r.unmount();
});

test("a Mac says to drag the app into Applications and what the Mac asks", async () => {
  useAgent(MAC);
  sessionStorage.setItem("og-this-computer-step:mac", "2");
  const r = await renderComponent(card("mac"));
  expect(r.container.textContent).toContain("on this Mac");
  expect(r.container.textContent).toContain("drag Acme into Applications");
  await act(async () => button(r.container, "It's installed").click());
  expect(r.container.textContent).toContain("see the screen and use the mouse and keyboard");
  await r.unmount();
});

test("the step survives a reload of the same card", async () => {
  useAgent(WINDOWS);
  const first = await renderComponent(card("request-1"));
  const download = link(first.container, "Download Acme for Windows");
  download.addEventListener("click", (event) => event.preventDefault());
  await act(async () => download.click());
  await act(async () => button(first.container, "It's installed").click());
  await first.unmount();

  const again = await renderComponent(card("request-1"));
  expect(again.container.textContent).toContain("Step 3\u00a0of 3");
  await again.unmount();
  const other = await renderComponent(card("request-2"));
  expect(other.container.textContent).toContain("Step 1\u00a0of 3");
  await other.unmount();
});

test("a note for a colleague copies the download link and says the person turns it on", async () => {
  useAgent(WINDOWS);
  let copied = "";
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (value: string) => void (copied = value) },
    configurable: true,
  });
  const r = await renderComponent(
    card(undefined, "https://app.example.com/desktop/download/windows"),
  );
  await act(async () => button(r.container, "Copy a note for a colleague").click());
  expect(copied).toContain("install the Acme app on my computer");
  expect(copied).toContain("here: https://app.example.com/desktop/download/windows ");
  expect(copied).toContain("I'll turn it on myself afterwards");
  expect(r.container.textContent).toContain("Copied.");
  expect(r.container.textContent).toContain("choose “It's installed”");
  await r.unmount();
});

test("a store link opens locally but the note and copy fallback use the web listing", async () => {
  useAgent(WINDOWS);
  const download = {
    label: "Get Acme for Windows",
    url: "ms-windows-store://pdp/?ProductId=EXAMPLE",
    shareUrl: "https://example.com/store/acme",
  };
  const r = await renderComponent(<ThisComputerCard productName="Acme" downloads={[download]} />);
  expect(link(r.container, download.label).getAttribute("href")).toBe(download.url);
  const share = button(r.container, "Copy a note for a colleague");
  let copied = "";
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (value: string) => void (copied = value) },
    configurable: true,
  });
  await act(async () => share.click());
  expect(copied).toContain(download.shareUrl);
  expect(copied).not.toContain(download.url);

  Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  await act(async () => share.click());
  expect(r.container.textContent).toContain(`Send them this link instead: ${download.shareUrl}`);
  expect(r.container.textContent).not.toContain(download.url);
  await r.unmount();
});
