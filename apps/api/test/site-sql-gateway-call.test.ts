/**
 * Unit: how the API reads a Site database call's failure (`callSiteDb`).
 */
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { siteSqlInsertStatements } from "../src/site-sql/format";
import { callSiteDb, SiteDbCallError } from "../src/site-sql/gateway";

const CONFIG = { origin: "https://internal.sites.test", secret: "s".repeat(32), timeoutMs: 1000 };
const SITE = "11111111-1111-4111-8111-111111111111";

async function failure(body: unknown, status = 503): Promise<SiteDbCallError> {
  try {
    await callSiteDb(CONFIG, SITE, "run", {}, async () => Response.json(body, { status }));
  } catch (error) {
    if (error instanceof SiteDbCallError) return error;
    throw error;
  }
  throw new Error("expected a failure");
}

test("a 503 on a write may have run, unless the gateway says nothing ran", async () => {
  const unknown = await failure({ error: { code: "internal", message: "lost" } });
  expect(unknown).toMatchObject({ status: 503, code: "unavailable", outcomeUnknown: true });
  const refused = await failure({
    error: {
      code: "internal",
      message: "The Site database is moving to its EU location; try again shortly",
      retryable: true,
      outcomeUnknown: false,
    },
  });
  expect(refused).toMatchObject({ status: 503, code: "unavailable", outcomeUnknown: false });
  expect(refused.message).toContain("EU location");
});

test("an answer lost part-way is unavailable, and a write may have run", async () => {
  const lost = async (operation: "run" | "export") => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"rows":['));
        controller.error(new DOMException("The operation timed out", "TimeoutError"));
      },
    });
    return await callSiteDb(CONFIG, SITE, operation, {}, async () => new Response(body)).then(
      () => null,
      (error: unknown) => error,
    );
  };
  expect(await lost("run")).toMatchObject({
    name: "SiteDbCallError",
    status: 503,
    outcomeUnknown: true,
    message: "The app database did not answer in time",
  });
  expect(await lost("export")).toMatchObject({ status: 503, outcomeUnknown: false });
});

test("a SQL dump loads back text holding NUL and tables with generated columns", () => {
  const db = new Database(":memory:");
  db.run("CREATE TABLE t (a TEXT, b TEXT GENERATED ALWAYS AS (a || '!') STORED, c INTEGER)");
  const text = "it's\0é";
  for (const statement of siteSqlInsertStatements({
    name: "t",
    columns: ["a", "b", "c"],
    generatedColumns: ["b"],
    rows: [
      [text, `${text}!`, 1],
      ["plain", "plain!", 2],
    ],
  }))
    db.run(statement);
  expect(db.query("SELECT a, typeof(a) AS kind, c FROM t ORDER BY c").all()).toEqual([
    { a: text, kind: "text", c: 1 },
    { a: "plain", kind: "text", c: 2 },
  ]);
  db.close();
});
