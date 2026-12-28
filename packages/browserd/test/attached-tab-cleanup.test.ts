import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  AttachedBrowserBridgeError,
  type AttachedBrowserBridgeOptions,
} from "../src/attached-bridge";
import { AttachedChromeCdpConnection } from "../src/attached-cdp";
import {
  type AttachedBrowserBridgeConnector,
  type AttachedBrowserBridgeTransport,
} from "../src/attached-cdp/bridge";
import {
  readAttachedTabLedger,
  writeAttachedTabLedger,
  type AttachedTabLedger,
} from "../src/attached-tab-ledger";
import { BrowserSupervisor } from "../src/supervisor";
import { protectedFieldsProbeAnswer } from "./fixtures/protected-fields-probe";

const DEVICE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GENERATION = "chrome-generation-1";
const TRANSPORT = {
  kind: "attached_chrome" as const,
  deviceId: DEVICE_ID,
  connectionGeneration: GENERATION,
  browserName: "Chrome",
  browserVersion: "151.0.0.0",
};
const BLANK = "data:text/html,";
const MINUTE = 60_000;
/** A caller that can take a continued session with no tab (null). */
const NO_OBSERVATION_OK = { acceptsNoObservation: true } as const;

type FakeTab = { url: string; title: string };

/** The Opengeni Browser extension over a person's Chrome, as far as tab
 * lifecycle, debugger attachment and generation fencing go. Each bridge
 * connection is fenced to the generation it was opened for. */
class FakeChromeProfile {
  generation = GENERATION;
  readonly tabs = new Map<string, FakeTab>([
    ["1", { url: "https://person.example.test/", title: "Mine" }],
  ]);
  /** Chrome's debugger attachments: one per tab, shared by every caller. */
  readonly attached = new Set<string>();
  readonly requests: Array<Record<string, unknown>> = [];
  failListing = 0;
  /** Runs as a controller connects to the profile. */
  onConnect: (() => void) | null = null;
  private nextTab = 10;
  private readonly events: Array<Record<string, unknown>> = [];

  readonly connect: AttachedBrowserBridgeConnector = async (options) => {
    this.onConnect?.();
    return this.bridge(options);
  };

  /** The page in a tab opens (or a person answers) a JavaScript dialog. */
  dialog(tabId: string, open: boolean): void {
    this.events.push({
      sequence: this.events.length + 1,
      tabId,
      sessionId: null,
      method: open ? "Page.javascriptDialogOpening" : "Page.javascriptDialogClosed",
      params: open
        ? { url: this.tabs.get(tabId)?.url, message: "Are you sure?", type: "confirm" }
        : { result: true, userInput: "" },
    });
  }

  /** A navigation of a tab's page starts; Chrome keeps listing the address it
   * shows until the new page commits. */
  startNavigation(tabId: string, url: string): void {
    this.events.push({
      sequence: this.events.length + 1,
      tabId,
      sessionId: null,
      method: "Page.frameStartedNavigating",
      params: { frameId: `frame-${tabId}`, url, navigationType: "differentDocument" },
    });
  }

  bridge(
    options: Pick<AttachedBrowserBridgeOptions, "connectionGeneration">,
  ): AttachedBrowserBridgeTransport {
    return {
      request: async <T>(payload: Readonly<Record<string, unknown>>) =>
        (await this.handle(options.connectionGeneration, payload)) as T,
      close: () => undefined,
    };
  }

  open(url: string): string {
    const id = String(this.nextTab++);
    this.tabs.set(id, { url, title: "" });
    return id;
  }

  closed(type: "tabs.close" | "debugger.detach"): string[] {
    return this.requests.filter((request) => request.type === type).map((r) => String(r.tabId));
  }

  private async handle(
    generation: string,
    payload: Readonly<Record<string, unknown>>,
  ): Promise<unknown> {
    if (payload.type !== "debugger.poll" && payload.type !== "debugger.command")
      this.requests.push({ ...payload });
    if (generation !== this.generation)
      throw new AttachedBrowserBridgeError("fenced", "attached browser connection changed", true);
    const tabId = String(payload.tabId);
    switch (payload.type) {
      case "tabs.list":
        if (this.failListing > 0) {
          this.failListing -= 1;
          throw new AttachedBrowserBridgeError(
            "resource_unavailable",
            "Chrome is not connected",
            true,
          );
        }
        return {
          tabs: [...this.tabs].map(([id, tab]) => ({
            id,
            title: tab.title,
            url: tab.url,
            active: id === "1",
            controllable: true,
          })),
        };
      case "tabs.create": {
        const id = this.open(String(payload.url));
        return { tab: { id, title: "", url: payload.url, active: false, controllable: true } };
      }
      case "tabs.close":
        this.attached.delete(tabId);
        this.tabs.delete(tabId);
        return { tabs: [] };
      case "debugger.attach":
        if (!this.tabs.has(tabId))
          throw new AttachedBrowserBridgeError("resource_unavailable", "no such tab", false);
        this.attached.add(tabId);
        return { attached: true };
      case "debugger.detach":
        this.attached.delete(tabId);
        return { detached: true };
      case "debugger.poll": {
        const events = this.events.filter(
          (event) => Number(event.sequence) > Number(payload.afterSequence ?? 0),
        );
        return { events, cursor: this.events.length, truncated: false };
      }
      case "debugger.command":
        if (!this.attached.has(tabId))
          throw new AttachedBrowserBridgeError(
            "debugger_unavailable",
            "Opengeni is not attached to this tab",
            false,
          );
        return { result: this.command(tabId, String(payload.method), payload.params) };
      default:
        return {};
    }
  }

  private command(tabId: string, method: string, params: unknown): unknown {
    const probe = protectedFieldsProbeAnswer(method, params);
    if (probe) return probe;
    const tab = this.tabs.get(tabId);
    if (method === "Page.getFrameTree")
      return {
        frameTree: {
          frame: { id: `frame-${tabId}`, loaderId: `loader-${tabId}`, url: tab?.url ?? BLANK },
        },
      };
    if (method === "Page.getLayoutMetrics")
      return {
        cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
        cssVisualViewport: {
          pageX: 0,
          pageY: 0,
          clientWidth: 800,
          clientHeight: 600,
          scale: 1,
        },
        cssContentSize: { x: 0, y: 0, width: 800, height: 600 },
      };
    if (method === "Accessibility.getFullAXTree") return { nodes: [] };
    if (method === "DOMSnapshot.captureSnapshot") return { strings: [], documents: [] };
    if (method === "Runtime.evaluate") {
      const expression = String((params as Record<string, unknown> | undefined)?.expression);
      return {
        result: { value: expression.includes("innerWidth") ? { width: 800, height: 600 } : 1 },
      };
    }
    return {};
  }
}

function reference(sequence: number) {
  return {
    browserSessionId: `22222222-2222-4222-8222-${sequence.toString().padStart(12, "0")}`,
    controllerGeneration: `controller-${sequence}`,
  };
}

async function withChrome(
  callback: (fixture: {
    chrome: FakeChromeProfile;
    root: string;
    clock: { now: number };
    open: () => Promise<BrowserSupervisor>;
  }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp("/tmp/ogb-attached-tabs-");
  const chrome = new FakeChromeProfile();
  const clock = { now: Date.now() };
  const opened: BrowserSupervisor[] = [];
  const root = join(directory, "state");
  try {
    await callback({
      chrome,
      root,
      clock,
      open: async () => {
        const supervisor = await BrowserSupervisor.open({
          rootDirectory: root,
          connectAttachedBridge: chrome.connect,
          now: () => clock.now,
        });
        opened.push(supervisor);
        return supervisor;
      },
    });
  } finally {
    await Promise.allSettled(opened.map(async (supervisor) => await supervisor.close()));
    await rm(directory, { recursive: true, force: true });
  }
}

function ledger(root: string, sequence: number): AttachedTabLedger | null {
  return readAttachedTabLedger(join(root, "sessions", reference(sequence).browserSessionId));
}

async function writeLeftovers(
  root: string,
  sequence: number,
  record: Partial<AttachedTabLedger>,
): Promise<void> {
  const sessionDirectory = join(root, "sessions", reference(sequence).browserSessionId);
  await mkdir(sessionDirectory, { recursive: true, mode: 0o700 });
  writeAttachedTabLedger(sessionDirectory, {
    version: 1,
    browserSessionId: reference(sequence).browserSessionId,
    deviceId: DEVICE_ID,
    connectionGeneration: GENERATION,
    settled: false,
    ownerPid: await exitedPid(),
    createdTabs: [],
    attachedTabs: [],
    selectedTab: null,
    closedBlankTabs: [],
    updatedAt: Date.now(),
    ...record,
  });
}

async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(20);
  }
}

/** The pid of a process that has exited: a crashed controller. */
async function exitedPid(): Promise<number> {
  const child = Bun.spawn(["true"]);
  await child.exited;
  return child.pid;
}

describe("attached Chrome sessions leave no empty tabs or debugger behind", () => {
  test("an idle session closes its empty tab, lets go of Chrome, and continues in its tab when used again", async () => {
    await withChrome(async ({ chrome, root, clock, open }) => {
      const supervisor = await open();
      const session = reference(1);
      const created = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      const first = created.observation!.target.id;
      expect(chrome.tabs.get(first)?.url).toBe(BLANK);
      // The agent opens a second tab and works in it. The empty tab it
      // started in closes as it moves on.
      const second = (await supervisor.openTarget(session)).target.id;
      expect(chrome.closed("tabs.close")).toEqual([first]);
      chrome.tabs.get(second)!.url = "https://work.example.test/";
      expect(chrome.attached.size).toBeGreaterThan(0);

      clock.now += 11 * MINUTE;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([session.browserSessionId]);
      // Only the session's own empty tab was closed; the person's tab and the
      // page the agent left stay, and Chrome is no longer being debugged.
      expect(chrome.closed("tabs.close")).toEqual([first]);
      expect([...chrome.tabs.keys()].sort()).toEqual(["1", second].sort());
      expect(chrome.attached.size).toBe(0);
      expect(ledger(root, 1)).toMatchObject({
        settled: true,
        createdTabs: [second],
        selectedTab: second,
        closedBlankTabs: [first],
        attachedTabs: [],
      });

      // The next request finds the session missing and the control plane
      // recovers it: it continues in the tab it was using, opening nothing.
      await expect(supervisor.listTargets(session)).rejects.toMatchObject({
        code: "resource_not_found",
      });
      const recovered = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      expect(recovered.observation!.target.id).toBe(second);
      expect(chrome.requests.filter((request) => request.type === "tabs.create")).toHaveLength(2);
      await expect(supervisor.observe(session, first)).rejects.toThrow(
        `this session closed this empty tab after it stopped using it; its current tab is ${second}`,
      );

      // An end leaves the page; it forgets the session's tabs.
      await supervisor.endSession(session);
      expect(chrome.tabs.has(second)).toBe(true);
      expect(chrome.attached.size).toBe(0);
      expect(ledger(root, 1)).toBeNull();
    });
  });

  test("a session that continues with none of its tabs left opens no tab in the person's window", async () => {
    await withChrome(async ({ chrome, clock, open }) => {
      const supervisor = await open();
      const session = reference(31);
      const created = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      const work = created.observation!.target.id;
      chrome.tabs.get(work)!.url = "https://work.example.test/";
      // The agent closes the tab it worked in, its last one.
      await supervisor.closeTarget(session, work);
      clock.now += 11 * MINUTE;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([session.browserSessionId]);
      const tabsBefore = chrome.requests.filter((request) => request.type === "tabs.create").length;

      // Any later call, even a read of the tab list, continues the session:
      // it still has no tab, and none appears in the person's window.
      const continued = { ...session, headed: true, transport: TRANSPORT };
      const recovered = await supervisor.createSession(continued, NO_OBSERVATION_OK);
      expect(recovered.observation).toBeNull();
      expect(chrome.requests.filter((request) => request.type === "tabs.create")).toHaveLength(
        tabsBefore,
      );
      expect([...chrome.tabs.keys()]).toEqual(["1"]);
      const listed = await supervisor.listTargets(session);
      expect(listed.map((target) => target.id)).toEqual(["1"]);
      expect(listed.some((target) => target.selected)).toBe(false);
      // The person's tab was not taken over either.
      expect(chrome.attached.size).toBe(0);
      // Nor by a repeated create, or two at once, which find the session
      // running with no tab of its own.
      const repeated = await Promise.all([
        supervisor.createSession(continued, NO_OBSERVATION_OK),
        supervisor.createSession(continued, NO_OBSERVATION_OK),
      ]);
      expect(repeated.map((again) => again.observation)).toEqual([null, null]);
      expect(chrome.attached.size).toBe(0);
      expect(chrome.requests.filter((request) => request.type === "tabs.create")).toHaveLength(
        tabsBefore,
      );
      // A caller from before such sessions cannot take one without a tab: it
      // gets a new tab of the session's own, never the person's.
      const older = await supervisor.createSession(continued);
      expect(older.observation!.target.id).not.toBe("1");
      expect(chrome.tabs.has(older.observation!.target.id)).toBe(true);
      expect(chrome.attached.has("1")).toBe(false);

      // Opening a tab when the agent asks for one still works.
      const opened = await supervisor.openTarget(session);
      expect(chrome.tabs.has(opened.target.id)).toBe(true);
      await supervisor.endSession(session);
    });
  });

  test("a caller from before sessions without a tab gets a new tab when the session continues with none", async () => {
    await withChrome(async ({ chrome, clock, open }) => {
      const supervisor = await open();
      const session = reference(33);
      const created = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      const work = created.observation!.target.id;
      chrome.tabs.get(work)!.url = "https://work.example.test/";
      await supervisor.closeTarget(session, work);
      clock.now += 11 * MINUTE;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([session.browserSessionId]);

      // An older API parses every create's observation, so it is given a
      // tab of the session's own, as before, and never the person's tab.
      const recovered = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      const tab = recovered.observation!.target.id;
      expect(tab).not.toBe("1");
      expect(chrome.tabs.get(tab)?.url).toBe(BLANK);
      expect(chrome.attached.has("1")).toBe(false);
      await supervisor.endSession(session);
    });
  });

  test("a session whose tab closed continues in another tab it opened, opening nothing", async () => {
    await withChrome(async ({ chrome, clock, open }) => {
      const supervisor = await open();
      const session = reference(32);
      const created = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      const first = created.observation!.target.id;
      chrome.tabs.get(first)!.url = "https://first.example.test/";
      const second = (await supervisor.openTarget(session)).target.id;
      chrome.tabs.get(second)!.url = "https://second.example.test/";
      clock.now += 11 * MINUTE;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([session.browserSessionId]);
      // While the session was released, its selected tab closed.
      chrome.tabs.delete(second);
      const tabsBefore = chrome.requests.filter((request) => request.type === "tabs.create").length;

      const recovered = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      expect(recovered.observation!.target.id).toBe(first);
      expect(chrome.requests.filter((request) => request.type === "tabs.create")).toHaveLength(
        tabsBefore,
      );
      await supervisor.endSession(session);
    });
  });

  test("a session closes the empty tab it opened as soon as it moves to another tab, and nothing else", async () => {
    await withChrome(async ({ chrome, root, open }) => {
      const supervisor = await open();
      const session = reference(7);
      const start = (
        await supervisor.createSession({ ...session, headed: true, transport: TRANSPORT })
      ).observation!.target.id;
      expect(chrome.tabs.get(start)?.url).toBe(BLANK);

      // The agent moves to the person's tab: the empty tab it started in
      // closes then, not ten idle minutes later.
      await supervisor.selectTarget(session, "1");
      expect(chrome.closed("tabs.close")).toEqual([start]);
      await expect(supervisor.observe(session, start)).rejects.toThrow(
        "browser target does not exist: this session closed this empty tab after it stopped using it; its current tab is 1",
      );

      // Moving away from the person's tab, or from a page the agent opened,
      // closes nothing.
      const page = (await supervisor.openTarget(session)).target.id;
      chrome.tabs.get(page)!.url = "https://work.example.test/";
      await supervisor.selectTarget(session, "1");
      expect(chrome.closed("tabs.close")).toEqual([start]);
      expect([...chrome.tabs.keys()].sort()).toEqual(["1", page].sort());
      expect(ledger(root, 7)).toMatchObject({
        createdTabs: [page],
        selectedTab: "1",
        closedBlankTabs: [start],
      });
    });
  });

  test("an empty tab on its way to a page stays when the session moves away from it", async () => {
    await withChrome(async ({ chrome, open }) => {
      const supervisor = await open();
      const session = reference(8);
      const start = (
        await supervisor.createSession({ ...session, headed: true, transport: TRANSPORT })
      ).observation!.target.id;
      // A navigation started in the empty tab; Chrome still lists it blank.
      chrome.startNavigation(start, "https://slow.example.test/");
      await Bun.sleep(300);
      expect(chrome.tabs.get(start)?.url).toBe(BLANK);

      await supervisor.selectTarget(session, "1");
      expect(chrome.closed("tabs.close")).toEqual([]);
      expect(chrome.tabs.has(start)).toBe(true);
    });
  });

  test("a session in use is not released", async () => {
    await withChrome(async ({ chrome, clock, open }) => {
      const supervisor = await open();
      const session = reference(2);
      const created = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      const tab = created.observation!.target.id;
      clock.now += 9 * MINUTE;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
      await supervisor.observe(session, tab);
      clock.now += 9 * MINUTE;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
      expect(chrome.attached.has(tab)).toBe(true);
      clock.now += 2 * MINUTE;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([session.browserSessionId]);
      expect(chrome.tabs.has(tab)).toBe(false);
    });
  });

  test("an agent's deliberate wait keeps its hold on Chrome until the wait's deadline", async () => {
    await withChrome(async ({ chrome, clock, open }) => {
      const supervisor = await open();
      const session = reference(2);
      const created = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      const tab = created.observation!.target.id;
      expect(await supervisor.holdForWait(session, { until: clock.now + 30 * MINUTE })).toBe(true);
      clock.now += 29 * MINUTE;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
      expect(chrome.attached.has(tab)).toBe(true);
      // The wait's turn gets the normal 10 idle minutes after it.
      clock.now += 11 * MINUTE - 1;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
      clock.now += 1;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([session.browserSessionId]);
      expect(chrome.attached.has(tab)).toBe(false);
    });
  });

  test("a session waiting on a JavaScript dialog keeps Chrome until the dialog is answered", async () => {
    await withChrome(async ({ chrome, clock, open }) => {
      const supervisor = await open();
      const session = reference(11);
      const tab = (
        await supervisor.createSession({ ...session, headed: true, transport: TRANSPORT })
      ).observation!.target.id;
      chrome.tabs.get(tab)!.url = "https://work.example.test/";
      // The agent's click opened a confirm; it asks the person and waits.
      chrome.dialog(tab, true);
      await waitFor(async () => (await supervisor.observe(session, tab)).dialog !== null);
      clock.now += 11 * MINUTE;
      // Chrome offers a dialog only to the debugger attached when it opened,
      // so letting go now would strand it; a restart would too.
      expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
      expect(chrome.attached.has(tab)).toBe(true);
      expect(supervisor.updateBlockers()).toContainEqual({
        kind: "browser_session",
        resourceId: session.browserSessionId,
        count: 1,
      });

      // Once it is answered, the idle session is released as any other.
      chrome.dialog(tab, false);
      await waitFor(async () => (await supervisor.observe(session, tab)).dialog === null);
      clock.now += 11 * MINUTE;
      expect(supervisor.updateBlockers()).toEqual([]);
      expect(await supervisor.releaseIdleBrowsers()).toEqual([session.browserSessionId]);
      expect(chrome.attached.size).toBe(0);
      expect(chrome.tabs.has(tab)).toBe(true);
    });
  });

  test("a dialog nobody answered for half an hour no longer holds the browser or updates", async () => {
    await withChrome(async ({ chrome, clock, open }) => {
      const supervisor = await open();
      const session = reference(15);
      const tab = (
        await supervisor.createSession({ ...session, headed: true, transport: TRANSPORT })
      ).observation!.target.id;
      chrome.tabs.get(tab)!.url = "https://work.example.test/";
      chrome.dialog(tab, true);
      await waitFor(async () => (await supervisor.observe(session, tab)).dialog !== null);
      clock.now += 29 * MINUTE;
      expect(await supervisor.releaseIdleBrowsers()).toEqual([]);
      expect(supervisor.updateBlockers()).toHaveLength(1);
      // Forgotten, or its close was never reported: the session is released
      // and an update may restart the controller, losing the dialog.
      clock.now += 2 * MINUTE;
      expect(supervisor.updateBlockers()).toEqual([]);
      expect(await supervisor.releaseIdleBrowsers()).toEqual([session.browserSessionId]);
      expect(chrome.attached.size).toBe(0);
      expect(chrome.tabs.has(tab)).toBe(true);
    });
  });

  test("a tab Chrome reports without an address, or with a very long one, never fails a session", async () => {
    await withChrome(async ({ chrome, open }) => {
      // Chrome reports a tab it just created, or one still loading, without
      // an address; a page's own data: URL can be very long.
      chrome.open("");
      const long = chrome.open(`data:text/html,${"x".repeat(70_000)}`);
      const supervisor = await open();
      const session = reference(16);
      const created = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      const targets = await supervisor.listTargets(session);
      expect(targets.map((target) => target.id)).toEqual(
        expect.arrayContaining([created.observation!.target.id, long]),
      );
    });
  });

  test("a controller shutdown closes the session's empty tab and lets go of Chrome", async () => {
    await withChrome(async ({ chrome, root, open }) => {
      const supervisor = await open();
      const session = reference(3);
      const created = await supervisor.createSession({
        ...session,
        headed: true,
        transport: TRANSPORT,
      });
      expect(chrome.attached.has(created.observation!.target.id)).toBe(true);
      await supervisor.close();
      expect(chrome.tabs.has(created.observation!.target.id)).toBe(false);
      expect(chrome.attached.size).toBe(0);
      expect(ledger(root, 3)?.settled).toBe(true);

      // The restarted controller recovers the session without opening a tab
      // in the person's window; the session opens one when it needs one.
      const successor = await open();
      const recovered = await successor.createSession(
        { ...session, headed: true, transport: TRANSPORT },
        NO_OBSERVATION_OK,
      );
      expect(recovered.observation).toBeNull();
      expect([...chrome.tabs.keys()]).toEqual(["1"]);
      const opened = await successor.openTarget(session);
      expect(opened.target.id).not.toBe(created.observation!.target.id);
      expect([...chrome.tabs.keys()].sort()).toEqual(["1", opened.target.id].sort());
    });
  });

  test("a session never closes or detaches a tab another session is using", async () => {
    await withChrome(async ({ chrome, root, clock, open }) => {
      const supervisor = await open();
      const first = reference(4);
      const second = reference(5);
      const shared = (
        await supervisor.createSession({ ...first, headed: true, transport: TRANSPORT })
      ).observation!.target.id;
      await supervisor.createSession({ ...second, headed: true, transport: TRANSPORT });
      clock.now += 11 * MINUTE;
      // The second session moves into the first session's empty tab.
      await supervisor.selectTarget(second, shared);
      expect(await supervisor.releaseIdleBrowsers()).toEqual([first.browserSessionId]);
      expect(chrome.tabs.has(shared)).toBe(true);
      expect(chrome.attached.has(shared)).toBe(true);
      expect((await supervisor.observe(second, shared)).target.id).toBe(shared);
      // The first session's cleanup is pending, not forgotten.
      expect(ledger(root, 4)).toMatchObject({ settled: false, createdTabs: [shared] });

      // Once the second session lets go too, the empty tab closes.
      await supervisor.endSession(second);
      expect(chrome.attached.has(shared)).toBe(false);
      expect(await supervisor.releaseAttachedLeftovers()).toEqual([first.browserSessionId]);
      expect(chrome.tabs.has(shared)).toBe(false);
      expect(ledger(root, 4)?.settled).toBe(true);
    });
  });

  test("a new controller cleans up after a crashed one without touching pages or the person's tabs", async () => {
    await withChrome(async ({ chrome, root, open }) => {
      const blank = chrome.open(BLANK);
      const used = chrome.open("https://work.example.test/");
      const persons = chrome.open(BLANK);
      chrome.attached.add(blank);
      chrome.attached.add(used);
      chrome.attached.add(persons);
      await writeLeftovers(root, 6, {
        createdTabs: [blank, used],
        attachedTabs: [blank, used],
        selectedTab: used,
      });
      const supervisor = await open();
      expect(await supervisor.releaseAttachedLeftovers()).toEqual([reference(6).browserSessionId]);
      expect(chrome.closed("tabs.close")).toEqual([blank]);
      expect(chrome.closed("debugger.detach")).toEqual([used]);
      expect(chrome.tabs.has(used)).toBe(true);
      expect(chrome.tabs.has(persons)).toBe(true);
      // Another session's attachment is not this session's to release.
      expect(chrome.attached.has(persons)).toBe(true);
      expect(ledger(root, 6)).toMatchObject({
        settled: true,
        createdTabs: [used],
        attachedTabs: [],
        closedBlankTabs: [blank],
        selectedTab: used,
      });
      // Recovered later, the session continues in the tab it was using.
      const recovered = await supervisor.createSession({
        ...reference(6),
        headed: true,
        transport: TRANSPORT,
      });
      expect(recovered.observation!.target.id).toBe(used);
    });
  });

  test("a leftover tab Chrome lists without an address yet is retried, not abandoned", async () => {
    await withChrome(async ({ chrome, root, open }) => {
      const loading = chrome.open("");
      await writeLeftovers(root, 17, { createdTabs: [loading] });
      const supervisor = await open();
      expect(await supervisor.releaseAttachedLeftovers()).toEqual([]);
      expect(chrome.tabs.has(loading)).toBe(true);
      expect(ledger(root, 17)).toMatchObject({ settled: false, createdTabs: [loading] });

      // Once it has loaded and shows nothing, the next sweep closes it.
      chrome.tabs.get(loading)!.url = BLANK;
      expect(await supervisor.releaseAttachedLeftovers()).toEqual([reference(17).browserSessionId]);
      expect(chrome.tabs.has(loading)).toBe(false);
      expect(ledger(root, 17)).toMatchObject({ settled: true, createdTabs: [] });
    });
  });

  test("a session a live controller still holds is left to it", async () => {
    await withChrome(async ({ chrome, root, open }) => {
      const blank = chrome.open(BLANK);
      await writeLeftovers(root, 7, { createdTabs: [blank], ownerPid: process.ppid });
      const supervisor = await open();
      expect(await supervisor.releaseAttachedLeftovers()).toEqual([]);
      expect(chrome.tabs.has(blank)).toBe(true);
      expect(ledger(root, 7)?.settled).toBe(false);
    });
  });

  test("a session a live controller takes over while the sweep runs is left to it", async () => {
    await withChrome(async ({ chrome, root, open }) => {
      const first = chrome.open(BLANK);
      const second = chrome.open(BLANK);
      await writeLeftovers(root, 12, { createdTabs: [first] });
      await writeLeftovers(root, 13, { createdTabs: [second] });
      // Both owners had exited when the sweep listed them. While it cleans
      // up the first, another controller on this machine takes over both.
      chrome.onConnect = () => {
        chrome.onConnect = null;
        for (const sequence of [12, 13]) {
          const directory = join(root, "sessions", reference(sequence).browserSessionId);
          writeAttachedTabLedger(directory, {
            ...readAttachedTabLedger(directory)!,
            ownerPid: process.ppid,
          });
        }
      };
      const supervisor = await open();
      await supervisor.releaseAttachedLeftovers();
      // The sweep had already started on one of them; the other is left to
      // its new owner, untouched.
      const settled = [12, 13].filter((sequence) => ledger(root, sequence)?.settled);
      expect(settled).toHaveLength(1);
      const kept = settled[0] === 12 ? 13 : 12;
      expect(ledger(root, kept)).toMatchObject({ settled: false, ownerPid: process.ppid });
      expect(chrome.tabs.has(kept === 12 ? first : second)).toBe(true);
      expect(chrome.closed("tabs.close")).toEqual([kept === 12 ? second : first]);
    });
  });

  test("ending a session another live controller holds leaves its tabs to that controller", async () => {
    await withChrome(async ({ chrome, root, open }) => {
      const blank = chrome.open(BLANK);
      chrome.attached.add(blank);
      await writeLeftovers(root, 14, {
        createdTabs: [blank],
        attachedTabs: [blank],
        ownerPid: process.ppid,
      });
      const supervisor = await open();
      await expect(supervisor.endSession(reference(14))).rejects.toMatchObject({
        code: "resource_not_found",
      });
      expect(chrome.tabs.has(blank)).toBe(true);
      expect(chrome.attached.has(blank)).toBe(true);
      expect(ledger(root, 14)).toMatchObject({ settled: false, ownerPid: process.ppid });
    });
  });

  test("cleanup that cannot reach Chrome is retried; a reconnected profile is never touched", async () => {
    await withChrome(async ({ chrome, root, open }) => {
      const blank = chrome.open(BLANK);
      const stale = chrome.open(BLANK);
      await writeLeftovers(root, 8, { createdTabs: [blank] });
      await writeLeftovers(root, 9, {
        createdTabs: [stale],
        connectionGeneration: "chrome-generation-0",
      });
      chrome.failListing = 1;
      const supervisor = await open();
      // The startup sweep may already be running; join it, then sweep again.
      await supervisor.releaseAttachedLeftovers();
      await supervisor.releaseAttachedLeftovers();
      expect(chrome.tabs.has(blank)).toBe(false);
      expect(ledger(root, 8)?.settled).toBe(true);
      // Tab ids from an older connection generation may name other tabs now.
      expect(chrome.tabs.has(stale)).toBe(true);
      expect(ledger(root, 9)).toMatchObject({ settled: true, createdTabs: [] });
    });
  });

  test("ending a released session settles the cleanup its release could not finish", async () => {
    await withChrome(async ({ chrome, root, open }) => {
      const blank = chrome.open(BLANK);
      await writeLeftovers(root, 10, { createdTabs: [blank], ownerPid: process.pid });
      chrome.failListing = 1;
      const supervisor = await open();
      await supervisor.releaseAttachedLeftovers();
      await expect(supervisor.endSession(reference(10))).rejects.toMatchObject({
        code: "resource_not_found",
      });
      expect(chrome.tabs.has(blank)).toBe(false);
      expect(ledger(root, 10)).toBeNull();
    });
  });
});

describe("shared debugger attachments", () => {
  test("shutdown releases Chrome's debugger only on tabs no other session holds", async () => {
    const chrome = new FakeChromeProfile();
    const shared = chrome.open("https://shared.example.test/");
    const own = chrome.open("https://own.example.test/");
    const connection = (inherited: string[] = []) =>
      new AttachedChromeCdpConnection(chrome.bridge({ connectionGeneration: GENERATION }), {
        browserName: "Chrome",
        browserVersion: "151.0.0.0",
        attachments: { deviceId: DEVICE_ID, connectionGeneration: GENERATION, inherited },
      });
    const first = connection();
    const second = connection([own]);
    chrome.attached.add(own);
    try {
      await first.send("Target.attachToTarget", { targetId: shared, flatten: true });
      await second.send("Target.attachToTarget", { targetId: shared, flatten: true });
      expect(first.debuggerHeldElsewhere(shared)).toBe(true);
      await first.shutdown();
      expect(chrome.closed("debugger.detach")).toEqual([]);
      expect(second.debuggerHeldElsewhere(shared)).toBe(false);
      // The inherited attachment is released as this connection's own.
      await second.shutdown();
      expect(chrome.closed("debugger.detach").sort()).toEqual([own, shared].sort());
      expect(second.leftoverAttachments()).toEqual([]);
    } finally {
      first.close();
      second.close();
    }
  });

  test("a debugger released by another controller attaches again without making the tab uncertain", async () => {
    const chrome = new FakeChromeProfile();
    const tab = chrome.open("https://shared.example.test/");
    const connection = new AttachedChromeCdpConnection(
      chrome.bridge({ connectionGeneration: GENERATION }),
      { browserName: "Chrome", browserVersion: "151.0.0.0" },
    );
    try {
      const { sessionId } = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: tab,
        flatten: true,
      });
      // Another controller's shutdown detached Chrome's debugger.
      chrome.attached.delete(tab);
      await expect(
        connection.send(
          "Input.dispatchMouseEvent",
          { type: "mouseMoved", x: 1, y: 1 },
          { sessionId },
        ),
      ).rejects.toMatchObject({ code: "resource_unavailable", retryable: true });
      const again = await connection.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: tab,
        flatten: true,
      });
      await expect(
        connection.send("Page.getFrameTree", {}, { sessionId: again.sessionId }),
      ).resolves.toBeDefined();
    } finally {
      connection.close();
    }
  });

  test("a detach that fails is reported as left over", async () => {
    const chrome = new FakeChromeProfile();
    const tab = chrome.open("https://shared.example.test/");
    const bridge = chrome.bridge({ connectionGeneration: GENERATION });
    const connection = new AttachedChromeCdpConnection(
      {
        request: async <T>(payload: Readonly<Record<string, unknown>>) => {
          if (payload.type === "debugger.detach")
            throw new AttachedBrowserBridgeError("timeout", "bridge timed out", true);
          return await bridge.request<T>(payload);
        },
        close: () => undefined,
      },
      { browserName: "Chrome", browserVersion: "151.0.0.0" },
    );
    await connection.send("Target.attachToTarget", { targetId: tab, flatten: true });
    await connection.shutdown();
    expect(connection.leftoverAttachments()).toEqual([tab]);
  });
});
