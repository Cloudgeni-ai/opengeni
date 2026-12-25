import * as fs from "node:fs";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AccountStore, type SecretCipher } from "../src/main/accounts";

const cipher: SecretCipher = {
  available: () => true,
  encrypt: (plain) => Buffer.from(plain),
  decrypt: (sealed) => sealed.toString(),
};

let directory = "";
let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "opengeni-accounts-"));
  warn = spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  warn.mockRestore();
  rmSync(directory, { recursive: true, force: true });
});

const open = () => new AccountStore(directory, cipher);
const index = () => join(directory, "accounts.json");
const backup = () => join(directory, "accounts.backup.json");
const ids = (store: AccountStore) => store.snapshot().accounts.map((account) => account.id);
/** What the files set aside contain. */
const setAside = () =>
  readdirSync(directory)
    .filter((name) => name.includes(".damaged-"))
    .map((name) => readFileSync(join(directory, name), "utf8"));
function signIn(store: AccountStore, subjectId: string) {
  return store.upsert(
    { baseUrl: "https://app.example.com", subjectId, email: subjectId, workspaceId: "w1" },
    `token-${subjectId}`,
  );
}

describe("an account list that can't be read", () => {
  for (const [damage, content] of [
    ["empty", ""],
    ["cut short", '{"accounts":[{"id":"a","email":"ann@example.com'],
    ["without accounts", '{"accounts":null}'],
  ] as const) {
    test(`${damage}: everyone stays signed in and the file is kept`, () => {
      const store = open();
      const ann = signIn(store, "ann");
      const bob = signIn(store, "bob");
      writeFileSync(index(), content);

      const again = open();
      expect(ids(again)).toEqual([ann.id, bob.id]);
      expect(again.active()?.id).toBe(bob.id);
      expect(again.token(ann.id)).toBe("token-ann");
      expect(readFileSync(index(), "utf8")).toBe(content);

      again.update(ann.id, { lastPath: "/workspaces/w1" });
      expect(setAside()).toEqual([content]);
      expect(ids(open())).toEqual([ann.id, bob.id]);
    });

    test(`${damage}, without a backup: signing in keeps the file`, () => {
      signIn(open(), "ann");
      rmSync(backup(), { force: true });
      writeFileSync(index(), content);

      const again = open();
      again.setActive(null);
      expect(readFileSync(index(), "utf8")).toBe(content);
      const cat = signIn(again, "cat");
      expect(setAside()).toEqual([content]);
      expect(ids(open())).toEqual([cat.id]);
    });
  }

  test("nothing from the file reaches the log", () => {
    signIn(open(), "ann");
    writeFileSync(index(), "ann@example.com secret");
    open();
    expect(warn.mock.calls).toEqual([["accounts.json couldn't be read (damaged)"]]);
  });

  test("a list that was only locked while the app started keeps its accounts", () => {
    const ann = signIn(open(), "ann");
    rmSync(backup(), { force: true });
    // A folder in its place fails to read on every system and for every user.
    renameSync(index(), `${index()}.held`);
    mkdirSync(index());
    const again = open();
    expect(ids(again)).toEqual([]);
    rmSync(index(), { recursive: true });
    renameSync(`${index()}.held`, index());

    const bob = signIn(again, "bob");
    expect(ids(open())).toEqual([ann.id, bob.id]);
    expect(setAside()).toEqual([]);
  });

  test("an entry this version doesn't understand is kept in a copy", () => {
    const ann = signIn(open(), "ann");
    const list = JSON.stringify({ accounts: [ann, { id: "other" }], activeId: ann.id });
    writeFileSync(index(), list);
    const again = open();
    expect(ids(again)).toEqual([ann.id]);
    again.update(ann.id, { lastPath: "/workspaces/w1" });
    expect(setAside()).toEqual([list]);
  });

  for (const [entry, damaged] of [
    ["one entry", (ann: object, bob: { id: string }) => [ann, { id: bob.id }]],
    ["every entry", () => [{ id: 1 }, null]],
  ] as const) {
    test(`${entry} not understood: the backup completes the list and isn't reduced`, () => {
      const store = open();
      const ann = signIn(store, "ann");
      const bob = signIn(store, "bob");
      const full = readFileSync(backup(), "utf8");
      const list = JSON.stringify({ accounts: damaged(ann, bob), activeId: bob.id });
      writeFileSync(index(), list);

      const again = open();
      expect(ids(again)).toEqual([ann.id, bob.id]);
      expect(again.active()?.id).toBe(bob.id);
      expect(readFileSync(backup(), "utf8")).toBe(full);
      again.update(ann.id, { lastPath: "/workspaces/w1" });
      expect(setAside()).toEqual([list]);
      expect(ids(open())).toEqual([ann.id, bob.id]);
    });
  }

  test("completing a list doesn't bring back who signed out in an older version", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    // The older version deletes the credential, and doesn't know the backup.
    rmSync(join(directory, "credentials", `${bob.id}.bin`));
    writeFileSync(index(), JSON.stringify({ accounts: [ann, null], activeId: ann.id }));
    expect(ids(open())).toEqual([ann.id]);
  });

  test("a full disk during a sign-in loses nobody", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    writeFileSync(index(), "damaged");
    const again = open();
    // Folders where the temporary files go: neither the list nor the backup can be written.
    const blocked = [index(), backup()].map((path) => `${path}.${process.pid}.tmp`);
    for (const path of blocked) mkdirSync(path);
    expect(() => signIn(again, "cat")).toThrow();
    for (const path of blocked) rmSync(path, { recursive: true });
    expect(readFileSync(index(), "utf8")).toBe("damaged");
    expect(ids(open())).toEqual([ann.id, bob.id]);
  });

  test("a list that was only locked keeps changes the backup lacks", () => {
    const ann = signIn(open(), "ann");
    const cat = { ...ann, id: "cat", subjectId: "cat" };
    // An older version added an account, so the backup doesn't have it.
    writeFileSync(index(), JSON.stringify({ accounts: [ann, cat], activeId: "cat" }));
    renameSync(index(), `${index()}.held`);
    mkdirSync(index());
    const again = open();
    expect(ids(again)).toEqual([ann.id]);
    rmSync(index(), { recursive: true });
    renameSync(`${index()}.held`, index());

    again.update(ann.id, { lastPath: "/workspaces/w1" });
    expect(ids(open())).toEqual([ann.id, "cat"]);
    expect(setAside()).toEqual([]);
  });

  test("a file that can't be set aside isn't overwritten", () => {
    signIn(open(), "ann");
    writeFileSync(index(), "damaged");
    const again = open();
    const now = spyOn(Date, "now").mockReturnValue(1);
    mkdirSync(join(directory, "accounts.damaged-1.json", "in-the-way"), { recursive: true });
    try {
      expect(() => signIn(again, "bob")).toThrow();
      expect(readFileSync(index(), "utf8")).toBe("damaged");
    } finally {
      now.mockRestore();
    }
  });

  test("damaged files someone removes while the app runs don't stop saving", () => {
    const ann = signIn(open(), "ann");
    writeFileSync(index(), "damaged");
    const again = open();
    rmSync(index());
    again.update(ann.id, { lastPath: "/workspaces/w1" });
    expect(open().get(ann.id)?.lastPath).toBe("/workspaces/w1");

    // The backup too: it is written again, so the next damaged list is covered.
    writeFileSync(backup(), "damaged");
    writeFileSync(index(), "damaged");
    const empty = open();
    rmSync(index());
    rmSync(backup());
    const bob = signIn(empty, "bob");
    writeFileSync(index(), "damaged");
    expect(ids(open())).toEqual([bob.id]);
  });

  test("a backup removed while the app runs is written again at the next sign-in", () => {
    const ann = signIn(open(), "ann");
    writeFileSync(backup(), "damaged");
    const blocked = join(directory, "accounts.backup.damaged-1.json");
    mkdirSync(join(blocked, "in-the-way"), { recursive: true });
    const now = spyOn(Date, "now").mockReturnValue(1);
    const again = open();
    now.mockRestore();
    expect(readFileSync(backup(), "utf8")).toBe("damaged");
    rmSync(backup());
    const bob = signIn(again, "bob");
    writeFileSync(index(), "damaged");
    expect(ids(open())).toEqual([ann.id, bob.id]);
  });

  test("a backup that was only locked still keeps everyone at the next sign-in", () => {
    const ann = signIn(open(), "ann");
    writeFileSync(index(), "damaged");
    renameSync(backup(), `${backup()}.held`);
    mkdirSync(backup());
    const again = open();
    expect(ids(again)).toEqual([]);
    rmSync(backup(), { recursive: true });
    renameSync(`${backup()}.held`, backup());

    const bob = signIn(again, "bob");
    expect(ids(open())).toEqual([ann.id, bob.id]);
    expect(setAside()).toEqual(["damaged"]);
  });

  test("a missing list with a backup that was only locked keeps everyone", () => {
    const ann = signIn(open(), "ann");
    rmSync(index());
    renameSync(backup(), `${backup()}.held`);
    mkdirSync(backup());
    const again = open();
    rmSync(backup(), { recursive: true });
    renameSync(`${backup()}.held`, backup());

    const bob = signIn(again, "bob");
    expect(ids(open())).toEqual([ann.id, bob.id]);
  });

  test("reading a locked list again keeps the account on screen active", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    // An older version switched accounts, so the backup doesn't know.
    const list = JSON.parse(readFileSync(index(), "utf8"));
    writeFileSync(index(), JSON.stringify({ ...list, activeId: ann.id }));
    renameSync(index(), `${index()}.held`);
    mkdirSync(index());
    const again = open();
    expect(again.active()?.id).toBe(bob.id);
    rmSync(index(), { recursive: true });
    renameSync(`${index()}.held`, index());

    again.update(bob.id, { lastPath: "/workspaces/w1" });
    expect(again.active()?.id).toBe(bob.id);
  });

  test("someone who signed out while the list was locked stays signed out", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    renameSync(index(), `${index()}.held`);
    mkdirSync(index());
    const now = spyOn(Date, "now").mockReturnValue(1);
    mkdirSync(join(directory, "accounts.damaged-1.json", "in-the-way"), { recursive: true });
    const again = open();
    again.remove(bob.id);
    expect(ids(again)).toEqual([ann.id]);
    now.mockRestore();
    rmSync(index(), { recursive: true });
    renameSync(`${index()}.held`, index());

    again.update(ann.id, { lastPath: "/workspaces/w1" });
    expect(ids(open())).toEqual([ann.id]);
  });

  test("the first save after a damaged list also makes a backup", () => {
    const ann = signIn(open(), "ann");
    rmSync(backup());
    writeFileSync(index(), JSON.stringify({ accounts: [ann, null], activeId: ann.id }));
    open().update(ann.id, { lastPath: "/workspaces/w1" });
    writeFileSync(index(), "");
    expect(ids(open())).toEqual([ann.id]);
  });

  test("a damaged list that can't be replaced stays in place, without extra copies", () => {
    const ann = signIn(open(), "ann");
    writeFileSync(index(), "damaged");
    const again = open();
    const rename = spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("locked"), { code: "EPERM" });
    });
    try {
      again.update(ann.id, { lastPath: "/a" });
      again.update(ann.id, { lastPath: "/b" });
    } finally {
      rename.mockRestore();
    }
    expect(readFileSync(index(), "utf8")).toBe("damaged");
    expect(setAside()).toEqual([]);
    again.update(ann.id, { lastPath: "/c" });
    expect(setAside()).toEqual(["damaged"]);
    expect(open().get(ann.id)?.lastPath).toBe("/c");
  });

  test("a list another program holds gets one copy at most, and the first error is the one logged", () => {
    const ann = signIn(open(), "ann");
    writeFileSync(index(), "damaged");
    const again = open();
    const refuse = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    let clock = 1;
    const now = spyOn(Date, "now").mockImplementation(() => clock++);
    const rename = spyOn(fs, "renameSync").mockImplementation(refuse("EPERM"));
    const remove = spyOn(fs, "rmSync").mockImplementation(refuse("EBUSY"));
    try {
      again.update(ann.id, { lastPath: "/a" });
      again.update(ann.id, { lastPath: "/b" });
      expect(warn).toHaveBeenLastCalledWith("accounts.json couldn't be saved (EPERM)");
    } finally {
      for (const mock of [remove, rename, now]) mock.mockRestore();
    }
    expect(readFileSync(index(), "utf8")).toBe("damaged");
    expect(setAside()).toEqual(["damaged"]);
    again.update(ann.id, { lastPath: "/c" });
    expect(setAside()).toEqual(["damaged"]);
    expect(open().get(ann.id)?.lastPath).toBe("/c");
  });
});

describe("an account list that can't be saved", () => {
  /** Runs with every replacement of a file failing, as on a full or locked disk. */
  function whileFailing(change: () => void) {
    const rename = spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    });
    try {
      change();
    } finally {
      rename.mockRestore();
    }
  }
  const temporaryFiles = () =>
    readdirSync(directory, { recursive: true }).filter((name) => String(name).endsWith(".tmp"));

  test("navigation and switching go on, and the next save includes them", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    whileFailing(() => {
      store.update(ann.id, { lastPath: "/workspaces/w1" });
      store.setActive(ann.id);
    });
    expect(store.active()?.lastPath).toBe("/workspaces/w1");
    expect(temporaryFiles()).toEqual([]);

    store.update(bob.id, { lastPath: "/workspaces/w2" });
    expect(open().active()).toMatchObject({ id: ann.id, lastPath: "/workspaces/w1" });
  });

  test("signing out finishes", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    whileFailing(() => store.remove(bob.id));
    expect(ids(store)).toEqual([ann.id]);
    expect(store.active()?.id).toBe(ann.id);
    expect(store.token(bob.id)).toBeNull();
  });

  test("a sign-in that fails leaves the accounts as they were", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const credentials = readdirSync(join(directory, "credentials"));
    // A folder where the temporary file goes: the credential is saved, the list isn't.
    const blocked = `${index()}.${process.pid}.tmp`;
    mkdirSync(blocked);
    expect(() => signIn(store, "bob")).toThrow();
    rmSync(blocked, { recursive: true });
    expect(ids(store)).toEqual([ann.id]);
    expect(store.active()?.id).toBe(ann.id);
    expect(readdirSync(join(directory, "credentials"))).toEqual(credentials);
  });

  test("signing in again that fails leaves the account signed out, without a credential", () => {
    const store = open();
    const ann = signIn(store, "ann");
    store.update(ann.id, { signedOut: true });
    const blocked = `${index()}.${process.pid}.tmp`;
    mkdirSync(blocked);
    expect(() => signIn(store, "ann")).toThrow();
    rmSync(blocked, { recursive: true });
    expect(store.get(ann.id)?.signedOut).toBe(true);
    expect(store.token(ann.id)).toBeNull();
  });
});

describe("the backup of the account list", () => {
  test("an install from before the backup gets one at launch, and its list isn't touched", () => {
    const ann = signIn(open(), "ann");
    rmSync(backup());
    const before = readFileSync(index(), "utf8");
    expect(ids(open())).toEqual([ann.id]);
    expect(readFileSync(index(), "utf8")).toBe(before);
    writeFileSync(index(), "");
    expect(open().active()?.id).toBe(ann.id);
  });

  test("a signed-out account doesn't come back from it", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    store.remove(ann.id);
    writeFileSync(index(), "");
    expect(ids(open())).toEqual([bob.id]);
  });

  test("nor does one that signed out in an older version", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    rmSync(join(directory, "credentials", `${bob.id}.bin`));
    writeFileSync(index(), "");
    expect(ids(open())).toEqual([ann.id]);
  });

  test("it knows the account used last", () => {
    const store = open();
    const ann = signIn(store, "ann");
    signIn(store, "bob");
    store.setActive(ann.id);
    writeFileSync(index(), "");
    expect(open().active()?.id).toBe(ann.id);
  });

  test("an account the server signed out doesn't come back signed in", () => {
    const store = open();
    const ann = signIn(store, "ann");
    store.update(ann.id, { signedOut: true });
    writeFileSync(index(), "");
    expect(open().get(ann.id)?.signedOut).toBe(true);
  });

  test("a list emptied by signing out stays empty", () => {
    const store = open();
    store.remove(signIn(store, "ann").id);
    expect(open().snapshot()).toEqual({ accounts: [], activeId: null });
  });

  test("a backup that can't be saved doesn't stop a sign-in", () => {
    mkdirSync(join(backup(), "in-the-way"), { recursive: true });
    const store = open();
    const now = spyOn(Date, "now").mockReturnValue(1);
    mkdirSync(join(directory, "accounts.backup.damaged-1.json", "in-the-way"), {
      recursive: true,
    });
    try {
      const ann = signIn(store, "ann");
      expect(ids(open())).toEqual([ann.id]);
    } finally {
      now.mockRestore();
    }
  });

  test("changes an older version made to the list win, also after going forward again", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    // The older version reads and writes only accounts.json, in the same format.
    const list = JSON.parse(readFileSync(index(), "utf8"));
    expect(list).toMatchObject({ activeId: bob.id, accounts: [{ id: ann.id }, { id: bob.id }] });
    writeFileSync(index(), JSON.stringify({ accounts: [list.accounts[0]], activeId: ann.id }));

    expect(ids(open())).toEqual([ann.id]);
    writeFileSync(index(), "");
    expect(ids(open())).toEqual([ann.id]);
  });
});

describe("lists that were set aside", () => {
  const day = 24 * 60 * 60 * 1000;
  const files = () => readdirSync(directory).sort();

  test("are deleted after 30 days, and nothing else is", () => {
    signIn(open(), "ann");
    const old = Date.now() - 31 * day;
    const recent = Date.now() - 29 * day;
    const kept = [
      `accounts.damaged-${recent}.json`,
      `accounts.damaged-${Date.now() + 31 * day}.json`,
      "accounts.damaged-notes.json",
      `my-accounts.damaged-${old}.json`,
    ];
    const gone = [`accounts.damaged-${old}.json`, `accounts.backup.damaged-${old}.json`];
    for (const name of [...kept, ...gone]) writeFileSync(join(directory, name), "damaged");

    open();
    expect(files()).toEqual(
      [...kept, "accounts.backup.json", "accounts.json", "credentials"].sort(),
    );
  });

  test("one that can't be deleted doesn't stop the app", () => {
    const ann = signIn(open(), "ann");
    mkdirSync(join(directory, `accounts.damaged-${Date.now() - 31 * day}.json`, "in-the-way"), {
      recursive: true,
    });
    expect(ids(open())).toEqual([ann.id]);
  });
});

describe("signing out while the list can't be saved", () => {
  const blocker = () => `${index()}.${process.pid}.tmp`;
  const credentials = () => readdirSync(join(directory, "credentials")).sort();

  test("the account isn't listed again after a restart", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    mkdirSync(join(blocker(), "in-the-way"), { recursive: true });
    store.remove(bob.id);
    expect(ids(store)).toEqual([ann.id]);
    expect(store.token(bob.id)).toBeNull();

    // Still blocked, then not: either way the account stays away.
    expect(ids(open())).toEqual([ann.id]);
    rmSync(blocker(), { recursive: true });
    const again = open();
    expect(ids(again)).toEqual([ann.id]);
    expect(again.active()?.id).toBe(ann.id);

    again.update(ann.id, { lastPath: "/workspaces/w1" });
    expect(credentials()).toEqual([`${ann.id}.bin`]);
    expect(readFileSync(index(), "utf8")).not.toContain(bob.id);
    expect(readFileSync(backup(), "utf8")).not.toContain(bob.id);
  });

  test("the same person can sign in again", () => {
    const store = open();
    const ann = signIn(store, "ann");
    mkdirSync(join(blocker(), "in-the-way"), { recursive: true });
    store.remove(ann.id);
    rmSync(blocker(), { recursive: true });

    const again = open();
    expect(ids(again)).toEqual([]);
    const back = signIn(again, "ann");
    expect(ids(open())).toEqual([back.id]);
    expect(open().token(back.id)).toBe("token-ann");
    expect(credentials()).toEqual([`${back.id}.bin`]);
  });

  test("a later sign-in made in an older version is kept", () => {
    const store = open();
    const ann = signIn(store, "ann");
    const bob = signIn(store, "bob");
    mkdirSync(join(blocker(), "in-the-way"), { recursive: true });
    store.remove(bob.id);
    rmSync(blocker(), { recursive: true });
    const credential = join(directory, "credentials", `${bob.id}.bin`);
    // Older versions still list the account, use its id again and don't know the note.
    writeFileSync(credential, "a later sign-in");

    expect(ids(open())).toEqual([ann.id, bob.id]);
    expect(credentials()).toEqual([`${ann.id}.bin`, `${bob.id}.bin`].sort());
  });

  test("an account that only lost its credential is still listed, to sign in again", () => {
    const ann = signIn(open(), "ann");
    const credential = join(directory, "credentials", `${ann.id}.bin`);
    // Older versions could leave an empty file when the power went out.
    writeFileSync(credential, "");
    expect(ids(open())).toEqual([ann.id]);
    expect(open().token(ann.id)).toBeNull();
    rmSync(credential);
    expect(ids(open())).toEqual([ann.id]);
  });
});
