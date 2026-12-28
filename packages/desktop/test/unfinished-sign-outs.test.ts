import { afterEach, describe, expect, jest, mock, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OPENGENI_WEB_PATHS } from "@opengeni/sdk/app-links";
import { electronStub } from "./electron-stub";

mock.module("electron", () => electronStub);
const { DesktopShell } = await import("../src/main/app");
const { AccountStore } = await import("../src/main/accounts");
const { UnfinishedSignOuts } = await import("../src/main/unfinished-sign-outs");

const DAY = 24 * 60 * 60 * 1000;
const SERVER = "https://team.example";
/** Not encryption, but nothing readable reaches the disk. */
const cipher = {
  available: () => true,
  encrypt: (value: string) => Buffer.from(Buffer.from(value).toString("hex")),
  decrypt: (value: Buffer) => Buffer.from(value.toString(), "hex").toString(),
};
const dirs: string[] = [];
afterEach(() => {
  jest.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function signOuts(options: { dir?: string; cipher?: typeof cipher } = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "desktop-sign-outs-"));
  dirs.push(dir);
  const state = { online: true, fails: false, tried: [] as string[] };
  const kept = new UnfinishedSignOuts(dir, {
    cipher: options.cipher ?? cipher,
    online: () => state.online,
    endSession: async (baseUrl, token) => {
      state.tried.push(`${baseUrl} ${token}`);
      if (state.fails) throw new Error("no answer");
    },
  });
  const files = () => {
    try {
      return readdirSync(join(dir, "sign-outs"));
    } catch {
      return [];
    }
  };
  return { dir, state, kept, files };
}

/** Let work that a timer started come to rest. */
async function rest() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

describe("the sign-outs a server hasn't heard of", () => {
  test("are kept encrypted, for the owner only, and end at the next launch", async () => {
    const first = signOuts();
    first.kept.keep(SERVER, "ogapp_secret");
    const [file] = first.files();
    const path = join(first.dir, "sign-outs", file!);
    expect(readFileSync(path, "utf8")).not.toContain("ogapp_secret");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);

    const next = signOuts({ dir: first.dir });
    await next.kept.finish();
    expect(next.state.tried).toEqual([`${SERVER} ogapp_secret`]);
    expect(next.files()).toEqual([]);
    await next.kept.finish();
    expect(next.state.tried).toHaveLength(1);
  });

  test("are not kept without real encryption", () => {
    const { kept, files } = signOuts({ cipher: { ...cipher, available: () => false } });
    kept.keep(SERVER, "ogapp_secret");
    expect(files()).toEqual([]);
  });

  test("reach the server by themselves once the computer is online again", async () => {
    jest.useFakeTimers();
    const { state, kept, files } = signOuts();
    state.online = false;
    kept.keep(SERVER, "ogapp_a");
    jest.advanceTimersByTime(30_000);
    await rest();
    expect(state.tried).toEqual([]);
    state.online = true;
    jest.advanceTimersByTime(30_000);
    await rest();
    expect(state.tried).toEqual([`${SERVER} ogapp_a`]);
    expect(files()).toEqual([]);
  });

  test("are tried less and less often at a server that doesn't answer", async () => {
    jest.useFakeTimers();
    const { state, kept, files } = signOuts();
    state.fails = true;
    kept.keep(SERVER, "ogapp_a");
    for (let minute = 0; minute < 120; minute += 1) {
      jest.advanceTimersByTime(60_000);
      await rest();
    }
    // 30 s, 1, 2, 4 and 8 minutes, then every 15.
    expect(state.tried.length).toBeGreaterThan(8);
    expect(state.tried.length).toBeLessThan(15);
    expect(files()).toHaveLength(1);
  });

  test("are deleted unopened when the session has expired, whichever way the clock was wrong", async () => {
    const { dir, state, kept, files } = signOuts();
    kept.keep(SERVER, "ogapp_a");
    const id = files()[0]!.replace(/^\d+-/u, "");
    for (const savedAt of [Date.now() - 7 * DAY, Date.now() + 8 * DAY]) {
      writeFileSync(join(dir, "sign-outs", `${savedAt}-${id}`), cipher.encrypt("{}"));
    }
    writeFileSync(join(dir, "sign-outs", "half-written.tmp"), "");
    await kept.finish();
    expect(state.tried).toEqual([`${SERVER} ogapp_a`]);
    expect(files()).toEqual([]);
  });

  test("wait for the next launch when the keyring doesn't open", async () => {
    let asked = 0;
    const first = signOuts({
      cipher: {
        ...cipher,
        decrypt: () => {
          asked += 1;
          throw new Error("locked");
        },
      },
    });
    first.kept.keep(SERVER, "ogapp_a");
    await first.kept.finish();
    await first.kept.finish();
    expect(asked).toBe(1);
    const next = signOuts({ dir: first.dir });
    await next.kept.finish();
    expect(next.state.tried).toEqual([`${SERVER} ogapp_a`]);
  });

  test("don't touch the keyring when there are none", async () => {
    const { kept } = signOuts({
      cipher: {
        available: () => {
          throw new Error("asked");
        },
        encrypt: cipher.encrypt,
        decrypt: () => {
          throw new Error("asked");
        },
      },
    });
    await kept.finish();
  });
});

/** The real sign-out, with the window, inbox and tray left out. */
function shellWith(answer: () => Promise<Response>) {
  const { dir, kept, files } = signOuts();
  (electronStub.session as Record<string, unknown>).fromPartition = () => ({
    fetch: answer,
    clearStorageData: async () => undefined,
  });
  (electronStub.net as Record<string, unknown>).fetch = answer;
  const store = new AccountStore(dir, cipher);
  const account = {
    baseUrl: SERVER,
    subjectId: "person",
    email: "p@example.com",
    workspaceId: null,
  };
  const { id } = store.upsert(account, "ogapp_a");
  const shell = Object.create(DesktopShell.prototype) as any;
  Object.assign(shell, {
    config: { scheme: "opengeni", productName: "Test", defaultServerUrl: SERVER },
    paths: OPENGENI_WEB_PATHS,
    store,
    signOuts: kept,
    clients: new Map(),
    failedLoads: new Map(),
    lastPaths: new Map(),
    pageMenuActions: new Map(),
    unreachable: null,
    window: null,
    inbox: { forget() {} },
    accountsChanged() {},
    pushWelcome() {},
    refreshTray: async () => undefined,
  });
  const keptCredentials = () =>
    files().map((file) =>
      JSON.parse(cipher.decrypt(readFileSync(join(dir, "sign-outs", file))).toString()),
    );
  return { shell, store, id, account, keptCredentials };
}

describe("signing out", () => {
  test("without a connection forgets the account and keeps its session to end later", async () => {
    const { shell, store, id, keptCredentials } = shellWith(async () => {
      throw new TypeError("net::ERR_INTERNET_DISCONNECTED");
    });
    await shell.signOut(id);
    expect(store.snapshot().accounts).toEqual([]);
    expect(store.token(id)).toBeNull();
    expect(keptCredentials()).toEqual([{ baseUrl: SERVER, token: "ogapp_a" }]);
  });

  test("keeps nothing once the server confirmed, or no longer knows the session", async () => {
    for (const status of [200, 401]) {
      const { shell, store, id, keptCredentials } = shellWith(async () =>
        Response.json({ signedOut: true }, { status }),
      );
      await shell.signOut(id);
      expect(store.snapshot().accounts).toEqual([]);
      expect(keptCredentials()).toEqual([]);
    }
  });

  test("keeps only the earlier session when the person signs in again meanwhile", async () => {
    const { shell, store, id, account, keptCredentials } = shellWith(async () => {
      store.upsert(account, "ogapp_b");
      throw new TypeError("net::ERR_INTERNET_DISCONNECTED");
    });
    await shell.signOut(id);
    expect(store.token(id)).toBe("ogapp_b");
    expect(keptCredentials()).toEqual([{ baseUrl: SERVER, token: "ogapp_a" }]);
  });
});

describe("the app", () => {
  const originals = {
    app: { ...electronStub.app },
    net: { ...electronStub.net },
    safeStorage: { ...electronStub.safeStorage },
    Menu: { ...electronStub.Menu },
  };
  afterEach(() => {
    for (const [name, original] of Object.entries(originals)) {
      const stub = electronStub[name as keyof typeof originals] as Record<string, unknown>;
      for (const key of Object.keys(stub)) delete stub[key];
      Object.assign(stub, original);
    }
    electronStub.powerMonitor.removeAllListeners();
  });

  /** The app as it is built at launch, with Electron answering for the system. */
  function launched(options: { dir?: string; backend?: string } = {}) {
    const dir = options.dir ?? mkdtempSync(join(tmpdir(), "desktop-sign-outs-"));
    dirs.push(dir);
    const requests: string[] = [];
    const server = { answer: async (_url: string) => Response.json({ signedOut: true }) };
    Object.assign(electronStub.app, {
      getPath: () => dir,
      getPreferredSystemLanguages: () => ["en"],
      getLoginItemSettings: () => ({}),
      on: () => undefined,
    });
    Object.assign(electronStub.net, {
      isOnline: () => true,
      fetch: async (url: string, init?: RequestInit) => {
        requests.push(`${url} ${new Headers(init?.headers).get("authorization")}`);
        return await server.answer(url);
      },
    });
    Object.assign(electronStub.safeStorage, {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => options.backend ?? "gnome_libsecret",
      encryptString: cipher.encrypt,
      decryptString: cipher.decrypt,
    });
    Object.assign(electronStub.Menu, { setApplicationMenu: () => undefined });
    const shell = new DesktopShell({
      appId: "ai.example.test",
      scheme: "opengeni",
      productName: "Test",
      defaultServerUrl: SERVER,
      welcomePagePath: join(dir, "welcome.html"),
    } as never) as any;
    const files = () => {
      try {
        return readdirSync(join(dir, "sign-outs"));
      } catch {
        return [];
      }
    };
    return { dir, shell, server, requests, files };
  }

  /** The real start, with the parts that aren't about signing out left out. */
  async function start(shell: any) {
    const quiet = {
      start() {},
      onChange() {},
      onActivity() {},
      onRecording() {},
      refreshCalendar() {},
    };
    Object.assign(shell, {
      registerIpc() {},
      openWindow() {},
      menu: () => null,
      refreshTray: async () => undefined,
      retryUnreachable() {},
      appShots: quiet,
      meetings: quiet,
      dictation: quiet,
      inbox: quiet,
    });
    const signals = (["SIGTERM", "SIGINT"] as const).map(
      (name) => [name, process.listeners(name)] as const,
    );
    shell.start();
    for (const [name, before] of signals) {
      for (const listener of process.listeners(name)) {
        if (!before.includes(listener)) process.off(name, listener);
      }
    }
  }
  const until = async (done: () => boolean) => {
    for (let index = 0; index < 400 && !done(); index += 1) await Bun.sleep(5);
    expect(done()).toBe(true);
  };
  const REQUEST = `${SERVER}/v1/native-app/sign-out Bearer ogapp_a`;

  test("ends the kept sessions on the server at launch, and when the computer wakes", async () => {
    const first = launched();
    first.shell.signOuts.keep(SERVER, "ogapp_a");
    expect(first.files()).toHaveLength(1);

    const { shell, server, requests, files } = launched({ dir: first.dir });
    server.answer = async () => Response.json({}, { status: 500 });
    await start(shell);
    await until(() => requests.length === 1);
    await shell.signOuts.running;
    // The server failed: kept for another try.
    expect(files()).toHaveLength(1);
    server.answer = async () => Response.json({ signedOut: true });
    electronStub.powerMonitor.emit("resume");
    await until(() => files().length === 0);
    expect(requests).toEqual([REQUEST, REQUEST]);
  });

  test.skipIf(process.platform !== "linux")("keeps nothing without a real keyring", () => {
    const { shell, files } = launched({ backend: "basic_text" });
    shell.signOuts.keep(SERVER, "ogapp_a");
    expect(files()).toEqual([]);
  });

  test("ends a sign-in made with the wrong account, now or later", async () => {
    for (const status of [200, 500]) {
      const { shell, server, requests, files } = launched();
      server.answer = async (url) => {
        if (url.endsWith("/sign-out")) return Response.json({}, { status });
        if (url.endsWith("/token")) {
          return Response.json({ accessToken: "ogapp_a", tokenType: "Bearer" });
        }
        return Response.json(url.includes("/workspaces") ? [] : { subjectId: "someone-else" });
      };
      Object.assign(shell, {
        reveal() {},
        pushWelcome() {},
        pending: {
          state: "state",
          verifier: "verifier",
          baseUrl: SERVER,
          computerLink: { subjectId: "person" },
        },
      });
      await shell.finishSignIn({ kind: "code", code: "code", state: "state" });
      expect(shell.welcomeError).toContain("different account");
      expect(requests).toContain(REQUEST);
      expect(files()).toHaveLength(status === 200 ? 0 : 1);
    }
  });
});
