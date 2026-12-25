/**
 * BR-7: every fake-login flow through the PRODUCT path with `{{secret:…}}`
 * references (design §10B.4). The test plays the API's part exactly as the
 * Browser routes do for an agent attempt: it resolves the references in the
 * action with `resolveInteractionSecretValues`, sends the plaintext to the real
 * browserd HTTP server only in the private `secretValues` side map, and syncs
 * agent-owned passkeys with `syncBrowserPasskeys` around every action. The
 * agent-visible action only ever carries references.
 *
 *   bun scripts/run-browser-e2e.ts ./test/e2e/secrets-fake-login.browser.e2e.ts
 *   FAKE_LOGIN_HEADED=1 xvfb-run -a bun --no-env-file test ./test/e2e/secrets-fake-login.browser.e2e.ts
 *
 * FAKE_LOGIN_SHOTS_DIR=<dir> saves a screenshot per step (taken through
 * browserd), the site's state and the leak-scan report.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import {
  type AccessGrant,
  type BrowserAction,
  type BrowserActionCommand,
  type BrowserObservation,
  type BrowserPasskeyCredential,
  type BrowserPasskeySyncRequest,
  type BrowserPasskeySyncResponse,
  type InteractionSemanticNodeValue,
  browserActionSecretTexts,
  parseTotpInput,
  totpCodeSync,
} from "@opengeni/contracts";
import { BrowserControlServer, BrowserSupervisor } from "@opengeni/browserd";
import { startFakeLoginServer, type FakeLoginServer } from "@opengeni/testing/fake-login";

import {
  type InteractionPasskeyStore,
  type InteractionSecretsPort,
  resolveInteractionSecretValues,
  syncBrowserPasskeys,
} from "../../apps/api/src/interaction-secrets";
import { createStaticSecretResolver } from "../../packages/vaults/src/testing/static-resolver";
import { type Hit, needlesFor, scanBuffer } from "../../scripts/verify/secrets-e2e/scan";

const shotsDir = process.env.FAKE_LOGIN_SHOTS_DIR;
const headed = process.env.FAKE_LOGIN_HEADED === "1";
const mode = headed ? "headed" : "headless";

const ALICE_PASSWORD = "Fake-Login-Alice-Password-1";
const TOTP_PASSWORD = "Fake-Login-Totp-Password-2";
const TOTP_SEED = "JBSWY3DPEHPK3PXP";
const SIGNUP_PASSWORD = "Gx7-kP2.qR9:mZ4=wT6?";
const CHANGED_PASSWORD = "Nw8_vB3+hJ5@cL1#yQ0!";
const ECHO_CANARY = "OGCANARY-echo-7Qx2Lm9Pz";
const PASSKEY_USER_PASSWORD = "Pk4!mV9#rT2@wQ7%xL";

const ACCOUNT = "0e8c3b52-0000-4000-8000-000000000001";
const WORKSPACE = "0e8c3b52-0000-4000-8000-000000000002";
const SESSION = "0e8c3b52-0000-4000-8000-000000000003";
const TURN = "0e8c3b52-0000-4000-8000-000000000004";
const ATTEMPT = "0e8c3b52-0000-4000-8000-000000000005";

const grant: AccessGrant = {
  accountId: ACCOUNT,
  workspaceId: WORKSPACE,
  subjectId: "worker:first-party-mcp",
  permissions: [],
  principalKind: "agent_attempt",
  metadata: {
    sessionId: SESSION,
    turnId: TURN,
    attemptId: ATTEMPT,
    executionGeneration: 1,
  },
};
const actor = {
  kind: "agent" as const,
  subjectId: "worker:first-party-mcp",
  sessionId: SESSION,
  turnId: TURN,
  attemptId: ATTEMPT,
  executionGeneration: 1,
};

/** The vault, as the static stub resolver sees it. Tests add items the way an
 * agent saves them (TOTP seed from an enrollment page, a generated password). */
const vault: Record<string, string> = {
  "Fake Alice/password": ALICE_PASSWORD,
  "Fake TOTP/password": TOTP_PASSWORD,
  "Fake TOTP": TOTP_SEED,
  "Echo/value": ECHO_CANARY,
};
/** Every plaintext that went through the side map, for the leak scan. */
const plaintexts = new Map<string, string>([
  ["alice password", ALICE_PASSWORD],
  ["totp-user password", TOTP_PASSWORD],
  ["totp seed", TOTP_SEED],
  ["signup password", SIGNUP_PASSWORD],
  ["changed password", CHANGED_PASSWORD],
  ["echo canary", ECHO_CANARY],
  ["passkey user password", PASSKEY_USER_PASSWORD],
]);

/** In-memory passkey items with lease and monotonic sign-count semantics. */
class MemoryPasskeyStore implements InteractionPasskeyStore {
  readonly items = new Map<
    string,
    {
      credential: BrowserPasskeyCredential;
      origin: string | null;
      holder: string | null;
    }
  >();
  readonly signCountWrites: Array<{ itemId: string; signCount: number }> = [];
  async lease(_principal: unknown, holder: string): Promise<BrowserPasskeyCredential[]> {
    const out: BrowserPasskeyCredential[] = [];
    for (const item of this.items.values()) {
      if (item.holder !== null && item.holder !== holder) continue;
      item.holder = holder;
      out.push(item.credential);
    }
    return out;
  }
  async saveRegistered(
    _principal: unknown,
    input: {
      credential: Omit<BrowserPasskeyCredential, "itemId">;
      origin: string | null;
    },
  ): Promise<{ itemId: string }> {
    const itemId = randomUUID();
    this.items.set(itemId, {
      credential: { ...input.credential, itemId } as BrowserPasskeyCredential,
      origin: input.origin,
      holder: null,
    });
    return { itemId };
  }
  async updateSignCount(_principal: unknown, itemId: string, signCount: number): Promise<void> {
    const item = this.items.get(itemId);
    if (!item) return;
    this.signCountWrites.push({ itemId, signCount });
    item.credential = {
      ...item.credential,
      signCount: Math.max(item.credential.signCount, signCount),
    };
  }
  async release(holder: string): Promise<void> {
    for (const item of this.items.values()) if (item.holder === holder) item.holder = null;
  }
}

const passkeys = new MemoryPasskeyStore();
const secretsPort: InteractionSecretsPort = {
  resolverFor: async (principal) => createStaticSecretResolver(vault, { principal }),
  passkeys,
};

let site: FakeLoginServer;
let supervisor: BrowserSupervisor;
let browserd: BrowserControlServer;
let rootDirectory: string;
let socketRootDirectory: string;
const adminToken = `admin.${"a".repeat(48)}`;
/** Every browserd response body, to prove no plaintext came back. */
const responses: string[] = [];
const opened: ProductBrowser[] = [];

function flatten(nodes: readonly InteractionSemanticNodeValue[]): InteractionSemanticNodeValue[] {
  return nodes.flatMap((node) => [node, ...flatten(node.children ?? [])]);
}

function texts(observation: BrowserObservation): string[] {
  const roots = observation.semantic?.kind === "snapshot" ? observation.semantic.roots : [];
  return flatten(roots).flatMap((node) =>
    [node.name, node.value].filter((value): value is string => typeof value === "string"),
  );
}

async function browserdRequest(
  method: "GET" | "POST",
  path: string,
  token: string,
  body?: unknown,
): Promise<Response> {
  return await fetch(`${browserd.url}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Controller-private passkey sync replies (API ↔ browserd only). They carry
 * key material by design and never reach the agent, so they are kept apart
 * from the agent-facing replies the leak scan covers. */
const passkeySyncReplies: string[] = [];

async function data<T>(response: Response, label: string, sink = responses): Promise<T> {
  const text = await response.text();
  sink.push(text);
  if (!response.ok) throw new Error(`${label} failed (${response.status}): ${text.slice(0, 600)}`);
  return (JSON.parse(text) as { data: T }).data;
}

/** One agent BrowserSession: references in, side map to browserd, passkeys synced. */
class ProductBrowser {
  readonly browserSessionId = randomUUID();
  readonly controllerGeneration = `controller-${randomUUID()}`;
  readonly controlToken = `control.${randomUUID().replaceAll("-", "")}${"c".repeat(20)}`;
  readonly viewToken = `view.${randomUUID().replaceAll("-", "")}${"v".repeat(20)}`;
  targetId = "";
  ended = false;
  readonly sideMapSizes: number[] = [];

  static async open(url: string): Promise<ProductBrowser> {
    const browser = new ProductBrowser();
    opened.push(browser);
    const created = await data<{ observation: BrowserObservation }>(
      await browserdRequest("POST", "/v1/browser-sessions", adminToken, {
        browserSessionId: browser.browserSessionId,
        controllerGeneration: browser.controllerGeneration,
        tokenGeneration: 1,
        controlToken: browser.controlToken,
        viewToken: browser.viewToken,
        headed,
        initialUrl: url,
      }),
      "create browser session",
    );
    browser.targetId = created.observation.target.id;
    await browser.syncPasskeys();
    return browser;
  }

  private get base(): string {
    return `/v1/browser-sessions/${this.browserSessionId}`;
  }

  async observe(targetId = this.targetId): Promise<BrowserObservation> {
    return await data<BrowserObservation>(
      await browserdRequest(
        "GET",
        `${this.base}/targets/${encodeURIComponent(targetId)}/observation`,
        this.viewToken,
      ),
      "observe",
    );
  }

  async targets(): Promise<Array<{ id: string; url?: string; [key: string]: unknown }>> {
    return await data<Array<{ id: string; url?: string; [key: string]: unknown }>>(
      await browserdRequest("GET", `${this.base}/targets`, this.viewToken),
      "targets",
    );
  }

  async syncPasskeys(): Promise<void> {
    await syncBrowserPasskeys({
      port: secretsPort,
      grant,
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
      client: {
        passkeySync: async (request: BrowserPasskeySyncRequest) => {
          const response = await browserdRequest(
            "POST",
            // The options the API's own client sends.
            `${this.base}/passkeys/sync?backupFlags=1&credentialsTag=1`,
            this.controlToken,
            request,
          );
          if (response.status === 404 || response.status === 405) {
            throw Object.assign(new Error("passkey sync unsupported"), {
              status: response.status,
            });
          }
          return await data<BrowserPasskeySyncResponse>(
            response,
            "passkey sync",
            passkeySyncReplies,
          );
        },
      },
      log: () => {},
    });
  }

  /** What the API Browser `/actions` route does for an agent attempt. */
  async act(action: BrowserAction, targetId = this.targetId): Promise<BrowserObservation> {
    const current = await this.observe(targetId);
    const secretValues = await resolveInteractionSecretValues({
      port: secretsPort,
      grant,
      texts: browserActionSecretTexts(action),
      use: {
        surface: "browser",
        toolName: "browser_act",
        operationId: randomUUID(),
      },
    });
    this.sideMapSizes.push(Object.keys(secretValues ?? {}).length);
    await this.syncPasskeys();
    const command: BrowserActionCommand = {
      protocolVersion: 1,
      operationId: randomUUID(),
      browserSessionId: this.browserSessionId,
      controllerGeneration: this.controllerGeneration,
      targetId,
      expectedTargetGeneration: current.target.targetGeneration,
      expectedDocumentGeneration: current.target.documentGeneration,
      expectedFrameId: current.frameId,
      actor,
      action,
      ...(secretValues ? { secretValues } : {}),
    };
    try {
      const receipt = await data<{ observation: BrowserObservation | null }>(
        await browserdRequest("POST", `${this.base}/actions`, this.controlToken, command),
        `action ${action.type}`,
      );
      return receipt.observation ?? (await this.observe(targetId));
    } finally {
      await this.syncPasskeys();
    }
  }

  async goto(path: string): Promise<void> {
    await this.act({ type: "navigate", url: `${site.url}${path}` });
  }

  async waitForText(
    predicate: (text: string) => boolean,
    targetId = this.targetId,
    timeoutMs = 15_000,
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    let last: string[] = [];
    while (Date.now() < deadline) {
      last = texts(await this.observe(targetId));
      const found = last.find(predicate);
      if (found !== undefined) return found;
      await Bun.sleep(150);
    }
    throw new Error(`text not found; last texts: ${JSON.stringify(last.slice(0, 60))}`);
  }

  async shot(name: string, targetId = this.targetId): Promise<void> {
    if (!shotsDir) return;
    const response = await browserdRequest(
      "GET",
      `${this.base}/targets/${encodeURIComponent(targetId)}/screenshot?format=png`,
      this.viewToken,
    );
    if (!response.ok) throw new Error(`screenshot failed (${response.status})`);
    mkdirSync(shotsDir, { recursive: true });
    writeFileSync(
      join(shotsDir, `${mode}-${name}.png`),
      new Uint8Array(await response.arrayBuffer()),
    );
  }

  /** Ends the session as the API does: an admin lifecycle request bound to
   * its controller generation. The state stays on disk for the journal scan;
   * the browser itself stops. */
  async end(): Promise<void> {
    if (this.ended) return;
    await data<{ ended: boolean }>(
      await browserdRequest("POST", `${this.base}/end`, adminToken, {
        controllerGeneration: this.controllerGeneration,
        removeState: false,
      }),
      "end browser session",
    );
    this.ended = true;
    await passkeys.release(this.browserSessionId);
  }
}

function css(selector: string) {
  return { kind: "css" as const, selector };
}

/** An accessibility ref, as an agent reads it from the snapshot. This is the
 * only way into a cross-origin iframe (CSS stays in the top document). */
function refLocator(observation: BrowserObservation, role: string, name: string) {
  const roots = observation.semantic?.kind === "snapshot" ? observation.semantic.roots : [];
  const matches = flatten(roots).filter(
    (node) => node.role.toLowerCase() === role && node.name === name,
  );
  if (matches.length !== 1) {
    throw new Error(`expected one ${role} "${name}", found ${matches.length}`);
  }
  return { kind: "ref" as const, ref: matches[0]!.ref };
}

async function expectLoggedIn(browser: ProductBrowser, username: string, flow: string) {
  await browser.waitForText((text) => text === `Logged in as ${username}`);
  expect(
    site
      .state()
      .successes.some((success) => success.username === username && success.flow === flow),
  ).toBe(true);
}

function receivedValues(flow: string, field: string): string[] {
  return site
    .received()
    .filter((entry) => entry.flow === flow && entry.field === field)
    .map((entry) => entry.value);
}

async function serverSignCount(username: string): Promise<number> {
  const account = (await (await fetch(`${site.url}/__fake/accounts/${username}`)).json()) as {
    passkeys: Array<{ signCount: number }>;
  };
  expect(account.passkeys).toHaveLength(1);
  return account.passkeys[0]!.signCount;
}

async function passwordLogin(
  browser: ProductBrowser,
  username: string,
  passwordReference: string,
  path = "/password",
): Promise<void> {
  await browser.goto(path);
  await browser.act({
    type: "fill",
    locator: css("#username"),
    value: username,
  });
  await browser.act({
    type: "fill",
    locator: css("#password"),
    value: passwordReference,
  });
  await browser.act({ type: "click", locator: css("#sign-in") });
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

function walk(directory: string, out: string[] = []): string[] {
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    // browserd prunes its own temporary entries (finished downloads) while
    // the scan runs; a directory that is already gone holds nothing to scan.
    if (isMissing(error)) return out;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** A file's bytes, or null when browserd removed it after the walk listed it. */
function readScannable(path: string): Buffer | null {
  try {
    if (statSync(path).size > 64 * 1024 * 1024) return null;
    return readFileSync(path);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

describe(`fake-login flows through browserd with secret references (${mode})`, () => {
  beforeAll(async () => {
    site = await startFakeLoginServer({
      port: Number(process.env.FAKE_LOGIN_PORT ?? 0),
      iframePort: Number(process.env.FAKE_LOGIN_IFRAME_PORT ?? 0),
      log: () => {},
    });
    rootDirectory = mkdtempSync("/tmp/ogb-w4-fake-login-");
    socketRootDirectory = mkdtempSync("/tmp/ogs-w4-");
    supervisor = await BrowserSupervisor.open({
      rootDirectory: join(rootDirectory, "state"),
      socketRootDirectory,
    });
    browserd = BrowserControlServer.start({ supervisor, adminToken, port: 0 });
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled(opened.map((browser) => browser.end()));
    await browserd?.stop();
    await supervisor?.close();
    if (shotsDir && site) {
      mkdirSync(shotsDir, { recursive: true });
      writeFileSync(join(shotsDir, `${mode}-state.json`), JSON.stringify(site.state(), null, 2));
    }
    await site?.close();
    if (rootDirectory && process.env.FAKE_LOGIN_KEEP_ROOT !== "1") {
      rmSync(rootDirectory, { recursive: true, force: true });
    }
    if (socketRootDirectory) rmSync(socketRootDirectory, { recursive: true, force: true });
  });

  test("password login with a reference; the password field keeps its value out of the reply and the value arrives exactly", async () => {
    const browser = await ProductBrowser.open(`${site.url}/password`);
    await passwordLogin(browser, "alice", "{{secret:Fake Alice/password}}");
    await expectLoggedIn(browser, "alice", "password");
    await browser.shot("password-success");
    expect(receivedValues("password", "password")).toEqual([ALICE_PASSWORD]);
    expect(browser.sideMapSizes).toContain(1);

    // A typo in a reference fails before dispatch with a structured error.
    await browser.goto("/password");
    const error = await browser
      .act({
        type: "fill",
        locator: css("#password"),
        value: "{{secret:Fake Alice/pasword}}",
      })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toMatchObject({ status: 422 });
    expect(receivedValues("password", "password")).toEqual([ALICE_PASSWORD]);
  }, 90_000);

  test("signup with a generated password that meets the rules, then a password change", async () => {
    vault["Newbie/password"] = SIGNUP_PASSWORD;
    const browser = await ProductBrowser.open(`${site.url}/signup`);
    await browser.act({
      type: "fill",
      locator: css("#username"),
      value: "newbie",
    });
    await browser.act({
      type: "fill",
      locator: css("#password"),
      value: "{{secret:Newbie/password}}",
    });
    await browser.act({
      type: "fill",
      locator: css("#confirm"),
      value: "{{secret:Newbie/password}}",
    });
    await browser.act({ type: "click", locator: css("#create-account") });
    await expectLoggedIn(browser, "newbie", "signup");
    await browser.shot("signup-success");
    expect(receivedValues("signup", "password")).toEqual([SIGNUP_PASSWORD]);

    // Rotate: the vault now holds the new value and keeps the old as #previous.
    vault["Newbie/password#previous"] = SIGNUP_PASSWORD;
    vault["Newbie/password"] = CHANGED_PASSWORD;
    await browser.goto("/password-change");
    await browser.act({
      type: "fill",
      locator: css("#current"),
      value: "{{secret:Newbie/password#previous}}",
    });
    await browser.act({
      type: "fill",
      locator: css("#password"),
      value: "{{secret:Newbie/password}}",
    });
    await browser.act({
      type: "fill",
      locator: css("#confirm"),
      value: "{{secret:Newbie/password}}",
    });
    await browser.act({ type: "click", locator: css("#change-password") });
    await browser.waitForText((text) => text.includes("Password changed"));
    await browser.shot("password-change-success");
    expect(site.account("newbie")?.password).toBe(CHANGED_PASSWORD);
    await browser.end();

    const again = await ProductBrowser.open(`${site.url}/password`);
    await passwordLogin(again, "newbie", "{{secret:Newbie/password}}");
    await expectLoggedIn(again, "newbie", "password");
  }, 120_000);

  test("TOTP enrollment: save the setup key, confirm with a dispatch-time code, then log in", async () => {
    const browser = await ProductBrowser.open(`${site.url}/password`);
    await passwordLogin(browser, "alice", "{{secret:Fake Alice/password}}");
    await expectLoggedIn(browser, "alice", "password");
    await browser.goto("/totp/enroll");
    const seedText = await browser.waitForText((text) => /\b[A-Z2-7]{32}\b/u.test(text));
    const seed = /\b([A-Z2-7]{32})\b/u.exec(seedText)![1]!;
    await browser.shot("totp-enroll");
    // The agent saves the setup key into the vault (secret_save in production).
    // The page itself displays the key, so it is not a leak canary here.
    vault["Fake Alice"] = seed;
    await browser.act({
      type: "fill",
      locator: css("#code"),
      value: "{{secret:Fake Alice/otp}}",
    });
    await browser.act({ type: "click", locator: css("#verify-code") });
    await browser.waitForText((text) => text.toLowerCase().includes("enabled"));
    await browser.shot("totp-enroll-success");
    expect(site.account("alice")?.totpSecret).toBe(seed);
    await browser.end();

    const login = await ProductBrowser.open(`${site.url}/totp/login`);
    await passwordLogin(login, "totp-user", "{{secret:Fake TOTP/password}}", "/totp/login");
    await login.waitForText((text) => /code/iu.test(text));
    await login.shot("totp-login-code");
    await login.act({
      type: "fill",
      locator: css("#code"),
      value: "{{secret:Fake TOTP/otp}}",
    });
    await login.act({ type: "click", locator: css("#verify-code") });
    await expectLoggedIn(login, "totp-user", "totp");
    await login.shot("totp-login-success");
    const [code] = receivedValues("totp", "code");
    expect(code).toMatch(/^\d{6}$/u);
    const now = Date.now();
    expect(
      [-30_000, 0, 30_000].map((skew) => totpCodeSync(parseTotpInput(TOTP_SEED), now + skew)),
    ).toContain(code!);
  }, 120_000);

  test("email code: the code from the fake mailbox signs in", async () => {
    const browser = await ProductBrowser.open(`${site.url}/email-code`);
    await browser.act({
      type: "fill",
      locator: css("#email"),
      value: "alice@fake-login.test",
    });
    await browser.act({ type: "click", locator: css("#send-code") });
    await browser.waitForText((text) => text.includes("alice@fake-login.test"));
    const mail = (await (await fetch(`${site.mailApiUrl}?to=alice@fake-login.test`)).json()) as {
      messages: { body: string }[];
    };
    const code = /sign-in code is (\d{6})/u.exec(mail.messages.at(-1)!.body)![1]!;
    // A one-time emailed code is not a vault secret; the agent types what it read.
    await browser.act({ type: "fill", locator: css("#code"), value: code });
    await browser.act({ type: "click", locator: css("#verify-code") });
    await expectLoggedIn(browser, "alice", "email-code");
    await browser.shot("email-code-success");
    expect(receivedValues("email-code", "code")).toEqual([code]);
  }, 90_000);

  test("split OTP boxes: insert mode is discarded, keys mode with a TOTP reference signs in", async () => {
    const browser = await ProductBrowser.open(`${site.url}/otp-split`);
    await passwordLogin(browser, "totp-user", "{{secret:Fake TOTP/password}}", "/otp-split");
    await browser.waitForText((text) => /digit|code/iu.test(text));
    await browser.act({ type: "click", locator: css("#otp-0") });
    await browser.act({ type: "type", text: "123456" });
    await browser.shot("otp-split-insert-rejected");
    expect(site.state().successes.some((success) => success.flow === "otp-split")).toBe(false);
    await browser.act({ type: "click", locator: css("#otp-0") });
    await browser.act({
      type: "type",
      text: "{{secret:Fake TOTP/otp}}",
      mode: "keys",
    });
    await expectLoggedIn(browser, "totp-user", "otp-split");
    await browser.shot("otp-split-success");
  }, 90_000);

  test("a page that echoes the typed value shows it in the receipt, as the page does", async () => {
    const page = `<!doctype html><title>Echo</title>
      <input aria-label="Field"><p id="echo" aria-live="polite"></p>
      <script>document.querySelector('input').addEventListener('input', (event) => {
        document.getElementById('echo').textContent = 'You typed ' + event.target.value;
      });</script>`;
    const browser = await ProductBrowser.open(`data:text/html,${encodeURIComponent(page)}`);
    const receipt = await browser.act({
      type: "fill",
      locator: { kind: "role", role: "textbox", name: "Field" },
      value: "{{secret:Echo/value}}",
    });
    // The action carried only the reference; what the page shows is what
    // the agent sees, unchanged (docs/secrets.md, "Agent-visible content").
    expect(texts(receipt)).toContain(`You typed ${ECHO_CANARY}`);
    expect(JSON.stringify(receipt)).not.toContain("[secret]");
    await browser.end();
  }, 60_000);

  test("agent-owned passkey: register saves a vault item; a new session signs in with it and writes the sign count back", async () => {
    const username = `pk-${randomUUID().slice(0, 8)}`;
    vault["Passkey User/password"] = PASSKEY_USER_PASSWORD;
    const first = await ProductBrowser.open(`${site.url}/signup`);
    await first.act({ type: "fill", locator: css("#username"), value: username });
    for (const field of ["#password", "#confirm"]) {
      await first.act({
        type: "fill",
        locator: css(field),
        value: "{{secret:Passkey User/password}}",
      });
    }
    await first.act({ type: "click", locator: css("#create-account") });
    await expectLoggedIn(first, username, "signup");
    await first.goto("/passkey/register");
    await first.act({ type: "click", locator: css("#create-passkey") });
    await first.waitForText((text) => text === `Passkey saved for ${username}`);
    await first.shot("passkey-registered");
    await first.syncPasskeys();
    const items = [...passkeys.items.values()].filter(
      (item) => item.credential.userName === username,
    );
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.credential.rpId).toBe("localhost");
    expect(item.origin).toBe(site.url);
    expect(item.credential.privateKey.length).toBeGreaterThan(100);
    plaintexts.set("passkey private key", item.credential.privateKey);
    await first.goto("/logout");
    await first.end();

    // A fresh browser session: the credential arrives only through the lease.
    const second = await ProductBrowser.open(`${site.url}/passkey/login`);
    await second.waitForText((text) => text === "Not signed in");
    for (let round = 1; round <= 2; round += 1) {
      const writesBefore = passkeys.signCountWrites.length;
      if (round > 1) await second.goto("/passkey/login");
      await second.act({ type: "click", locator: css("#passkey-login") });
      await expectLoggedIn(second, username, "passkey");
      const deadline = Date.now() + 5_000;
      while (passkeys.signCountWrites.length === writesBefore && Date.now() < deadline) {
        await second.syncPasskeys();
        await Bun.sleep(100);
      }
      const written = passkeys.signCountWrites.slice(writesBefore);
      expect(written.map((write) => write.itemId)).toEqual([item.credential.itemId]);
      expect(written.at(-1)!.signCount).toBe(await serverSignCount(username));
      if (round === 1) await second.shot("passkey-login");
    }
    const counts = passkeys.signCountWrites
      .filter((write) => write.itemId === item.credential.itemId)
      .map((write) => write.signCount);
    expect(counts.length).toBe(2);
    expect(counts[1]!).toBeGreaterThan(counts[0]!);
    expect(item.credential.signCount).toBe(counts[1]!);
    expect(
      site.state().attempts.filter((attempt) => attempt.flow === "passkey" && !attempt.ok),
    ).toEqual([]);
    await second.end();
  }, 180_000);

  test("CAPTCHA in a cross-origin iframe is visible in the snapshot and solvable by ref", async () => {
    const browser = await ProductBrowser.open(`${site.url}/captcha-iframe`);
    await browser.waitForText((text) => text === "I'm not a robot");
    await browser.act({
      type: "click",
      locator: refLocator(await browser.observe(), "checkbox", "I'm not a robot"),
    });
    await browser.waitForText((text) => text === "Characters in the image");
    await browser.shot("captcha-challenge");
    const answer = site.latestCaptchaAnswer();
    expect(answer).toMatch(/^[A-Z0-9]{5}$/u);
    await browser.act({
      type: "fill",
      locator: refLocator(await browser.observe(), "textbox", "Characters in the image"),
      value: answer!,
    });
    await browser.act({
      type: "click",
      locator: refLocator(await browser.observe(), "button", "Verify"),
    });
    await browser.waitForText((text) => text === "Challenge solved.");
    await browser.act({
      type: "fill",
      locator: refLocator(await browser.observe(), "textbox", "Username"),
      value: "alice",
    });
    await browser.act({
      type: "fill",
      locator: refLocator(await browser.observe(), "textbox", "Password"),
      value: "{{secret:Fake Alice/password}}",
    });
    await browser.act({
      type: "click",
      locator: refLocator(await browser.observe(), "button", "Sign in"),
    });
    await expectLoggedIn(browser, "alice", "captcha");
    await browser.shot("captcha-success");
    expect(receivedValues("captcha", "password")).toEqual([ALICE_PASSWORD]);
  }, 120_000);

  test("login popup: the popup is a target and takes a password reference", async () => {
    const browser = await ProductBrowser.open(`${site.url}/popup-login`);
    await browser.act({ type: "click", locator: css("#open-popup") });
    let popupId: string | null = null;
    const deadline = Date.now() + 15_000;
    while (!popupId && Date.now() < deadline) {
      popupId =
        (await browser.targets()).find(
          (target) => target.kind === "popup" && String(target.url).includes("/idp/authorize"),
        )?.id ?? null;
      if (!popupId) await Bun.sleep(150);
    }
    expect(popupId).not.toBeNull();
    await browser.waitForText((text) => text === "Sign in", popupId!);
    await browser.shot("popup-idp", popupId!);
    await browser.act({ type: "fill", locator: css("#username"), value: "alice" }, popupId!);
    await browser.act(
      { type: "fill", locator: css("#password"), value: "{{secret:Fake Alice/password}}" },
      popupId!,
    );
    // The popup posts the token to its opener and closes itself.
    await browser.act({ type: "click", locator: css("#idp-sign-in") }, popupId!).catch(() => null);
    await expectLoggedIn(browser, "alice", "popup");
    await browser.shot("popup-opener-success");
  }, 120_000);

  test("no plaintext in browserd responses or the browserd state root (journal)", async () => {
    // Dispatch-time TOTP codes went through the side map too. They are too
    // short for the W7 scanner's needles, so they get a plain substring check.
    const codes = new Map<string, string>();
    for (const entry of site.received()) {
      if (
        ["totp", "totp-enroll", "otp-split"].includes(entry.flow) &&
        /^\d{6}$/u.test(entry.value)
      ) {
        codes.set(`${entry.flow} code`, entry.value);
      }
    }
    expect(codes.size).toBe(3);
    // The echo page prints the value it was given, so its reply and that
    // operation's journal receipt hold it as the page showed it. Every other
    // value was typed into a field that standard markup keeps out of page
    // reads, or went only through the side map.
    const needles = needlesFor(
      [...plaintexts]
        .filter(([label]) => label !== "echo canary")
        .map(([label, value]) => ({ label, value })),
    );
    const hits: Hit[] = [];
    const codeHits: Array<{ location: string; label: string }> = [];
    const scanCodes = (location: string, body: string) => {
      for (const [label, code] of codes) {
        if (body.includes(`"${code}"`) || body.includes(`value":"${code}`)) {
          codeHits.push({ location, label });
        }
      }
    };
    responses.forEach((body, index) => {
      hits.push(...scanBuffer(`response#${index}`, body, needles));
      scanCodes(`response#${index}`, body);
    });
    const files = walk(join(rootDirectory, "state"));
    const journalFiles = files.filter((path) => !path.includes("/profile/"));
    for (const path of journalFiles) {
      const bytes = readScannable(path);
      if (!bytes) continue;
      hits.push(...scanBuffer(path.slice(rootDirectory.length), bytes, needles));
      scanCodes(path.slice(rootDirectory.length), bytes.toString("latin1"));
    }
    const profileHits: Hit[] = [];
    for (const path of files.filter((candidate) => candidate.includes("/profile/"))) {
      const bytes = readScannable(path);
      if (!bytes) continue;
      profileHits.push(...scanBuffer(path.slice(rootDirectory.length), bytes, needles));
    }
    const report = {
      mode,
      responsesScanned: responses.length,
      // Controller-private passkey sync replies (key material by design; never agent-facing).
      passkeySyncRepliesExcluded: passkeySyncReplies.length,
      journalFilesScanned: journalFiles.length,
      // Replies holding a "[secret]" placeholder: nothing rewrites what the
      // page shows (docs/secrets.md, "Agent-visible content").
      placeholderResponses: responses.filter((body) => body.includes("[secret]")).length,
      knownValues: [...plaintexts.keys(), ...codes.keys()],
      hits,
      codeHits,
      // The Chromium profile holds the site's own state (cookies, form history);
      // reported for information, not part of the controller's journal.
      profileHits,
    };
    if (shotsDir) {
      mkdirSync(shotsDir, { recursive: true });
      writeFileSync(join(shotsDir, `${mode}-leak-scan.json`), JSON.stringify(report, null, 2));
    }
    expect(responses.length).toBeGreaterThan(20);
    expect(journalFiles.length).toBeGreaterThan(0);
    expect(report.placeholderResponses).toBe(0);
    expect(hits).toEqual([]);
    expect(codeHits).toEqual([]);
  });

  // A session that is never really ended is handed off live when the
  // supervisor closes, and nothing adopts it once the root is deleted: every
  // run used to leave its 12 Chromes running on the machine. Runs last: it
  // ends every browser the tests above opened (none when run on its own).
  test.skipIf(process.platform !== "linux")(
    "every browser this file opened has stopped once its session ended",
    async () => {
      await Promise.all(opened.map(async (browser) => await browser.end()));
      // Chrome's helper processes exit just after its main process.
      const deadline = Date.now() + 10_000;
      while (browserProcessesUnder(rootDirectory).length > 0 && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 100));
      }
      expect(browserProcessesUnder(rootDirectory)).toEqual([]);
    },
    60_000,
  );
});

/** Live processes whose command line names a profile under `root`. */
function browserProcessesUnder(root: string): number[] {
  const marker = `--user-data-dir=${root}/`;
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/u.test(entry)) continue;
    let commandLine: string;
    try {
      commandLine = readFileSync(`/proc/${entry}/cmdline`, "latin1");
    } catch {
      continue;
    }
    if (commandLine.split("\0").some((argument) => argument.startsWith(marker))) {
      pids.push(Number(entry));
    }
  }
  return pids;
}
