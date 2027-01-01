import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { bridge } from "./bridge.ts";
import { cursorLogins, type CursorAccount } from "./cursor-login.ts";

const key = randomBytes(32).toString("hex");
const account: CursorAccount = {
  apiKey: "fixture-key",
  expiresAtMs: 1,
  userId: "7",
  email: "owner@example.test",
  models: ["composer-2.5"],
};

test("a sign-in is pending, then handed out once, and needs the service key", async () => {
  let approve: (value: CursorAccount) => void = () => {};
  const logins = cursorLogins((onUrl) => {
    onUrl("https://cursor.example.test/login");
    return new Promise((resolve) => (approve = resolve));
  });
  const unused = Object.assign(() => ({ send: async () => ({ text: "" }), close() {} }), {});
  const app = bridge(key, new Map([["fixture", unused]]), undefined, undefined, logins);
  const url = await app.listen(0);
  const post = (path: string, secret = key) =>
    fetch(url + path, { method: "POST", headers: { authorization: `Bearer ${secret}` } });
  try {
    expect((await post("/cursor/logins", "wrong")).status).toBe(401);
    const started = (await (await post("/cursor/logins")).json()) as { id: string; url: string };
    expect(started.url).toBe("https://cursor.example.test/login");
    const take = async () => (await post(`/cursor/logins/${started.id}/take`)).json();
    expect(await take()).toEqual({ status: "pending" });
    approve(account);
    await Bun.sleep(0);
    expect(await take()).toEqual({ status: "connected", account });
    expect(await take()).toEqual({ status: "failed" });
  } finally {
    app.close();
  }
});

test("a sign-in that cannot start says so without the library's message", async () => {
  const logins = cursorLogins(async () => {
    throw new Error("secret url");
  });
  await expect(logins.start()).rejects.toThrow("Cursor sign-in could not start");
});
