import { test, expect } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  checkAge,
  expectedFiles,
  groupRuns,
  parseConfig,
  parseEnvironment,
  retainedRuns,
  weekStart,
  type BackupConfig,
  type ResticSnapshot,
  type Run,
} from "./config";
import {
  PLAN_OUTPUT_LIMIT,
  parsePlan,
  planScript,
  rangeScripts,
  tableLines,
  tablesCheck,
} from "./tables";
import {
  concatenate,
  fanout,
  ordered as joinInOrder,
  run as runCommands,
  type Command,
} from "./process";
import { redactor } from "./redact";
import { parseRelationSizes, recordMetrics, renderMetrics } from "./metrics";

const config: BackupConfig = parseConfig({
  repository: "s3:https://storage.example.internal/backups/database",
  passwordFile: "/etc/opengeni-backup/restic-password",
  stateDirectory: "/tmp/fixture-state",
  timeZone: "Europe/Oslo",
  databases: [
    { name: "app", service: "app" },
    { name: "workflow", service: "workflow" },
  ],
  rolesService: "app",
});

function snapshot(run: string, name: string, time: string, complete = true): ResticSnapshot {
  return {
    id: `${run}-${name}`,
    time,
    hostname: "opengeni",
    paths: [`/${name}`],
    tags: ["opengeni-backup", `run=${run}`, ...(complete ? ["complete"] : [])],
    summary: { total_bytes_processed: 10 },
  };
}
function completeRun(id: string, time: string): Run {
  return { id, time, complete: true, files: [] };
}

test("config defaults, validation and reserved names", () => {
  expect(config.host).toBe("opengeni");
  expect(config.retention).toEqual({ daily: 7, weekly: 4 });
  for (const patch of [
    { repository: "--option=x" },
    { repository: "relative/path" },
    { repository: "/srv/../backups" },
    { passwordFile: "relative" },
    { timeZone: "bad/zone" },
    { stateDirectory: "/" },
    { host: "two words" },
    { retention: { daily: 0 } },
    { databases: [config.databases[0], config.databases[0]] },
    { databases: [{ name: "roles", service: "x" }] },
  ]) {
    expect(() => parseConfig({ ...config, ...patch })).toThrow();
  }
  expect(parseConfig({ ...config, repository: "/srv/backups" }).repository).toBe("/srv/backups");
});
test("ordered tables: validation, and a .tables file beside the archive", () => {
  const ordered = parseConfig({
    ...config,
    databases: [
      {
        name: "app",
        service: "app",
        orderedTables: [{ table: "public.events", key: ["session_id", "sequence"] }],
      },
      { name: "workflow", service: "workflow" },
    ],
  });
  expect(ordered.databases[1]!.orderedTables).toEqual([]);
  expect(expectedFiles(ordered)).toEqual(["app.dump", "app.tables", "workflow.dump", "roles.sql"]);
  for (const orderedTables of [
    [{ table: "events", key: ["id"] }],
    [{ table: "public.Events", key: ["id"] }],
    [{ table: "public.events; drop", key: ["id"] }],
    [{ table: "public.events", key: [] }],
    [{ table: "public.events", key: ["id", "id"] }],
    [{ table: "public.events", key: ["id desc"] }],
    [
      { table: "public.events", key: ["id"] },
      { table: "public.events", key: ["id"] },
    ],
  ])
    expect(() =>
      parseConfig({ ...config, databases: [{ name: "app", service: "app", orderedTables }] }),
    ).toThrow();
});
test("a run with ordered tables is complete only with its .tables file tagged; older runs stay complete", () => {
  const runs = groupRuns(
    [
      snapshot("new", "app.dump", "2026-10-06T01:15:00Z"),
      snapshot("new", "app.tables", "2026-10-06T01:20:00Z"),
      snapshot("new", "workflow.dump", "2026-10-06T03:00:00Z"),
      snapshot("new", "roles.sql", "2026-10-06T03:01:00Z"),
      snapshot("partial", "app.dump", "2026-10-07T01:15:00Z"),
      snapshot("partial", "app.tables", "2026-10-07T01:20:00Z", false),
      snapshot("partial", "workflow.dump", "2026-10-07T03:00:00Z"),
      snapshot("partial", "roles.sql", "2026-10-07T03:01:00Z"),
      snapshot("old", "app.dump", "2026-10-05T01:15:00Z"),
      snapshot("old", "workflow.dump", "2026-10-05T03:00:00Z"),
      snapshot("old", "roles.sql", "2026-10-05T03:01:00Z"),
    ],
    config,
  );
  expect(runs.map((r) => [r.id, r.complete, r.files.length])).toEqual([
    ["partial", false, 4],
    ["new", true, 4],
    ["old", true, 3],
  ]);
  expect(runs[1]!.files.map((f) => f.name)).toEqual([
    "app.dump",
    "app.tables",
    "workflow.dump",
    "roles.sql",
  ]);
});
test("the ordered tables stream check accepts only whole, well-formed streams", async () => {
  const check = async (parts: string[], expected?: string[]) => {
    const sink = tablesCheck(expected);
    const done = new Promise<void>((resolve, reject) => {
      sink.on("finish", resolve);
      sink.on("error", reject);
    });
    for (const part of parts) sink.write(Buffer.from(part));
    sink.end();
    return done;
  };
  const header = "SET client_encoding = 'UTF8';\n";
  const a = 'COPY "public"."a" (id, body) FROM stdin;\n1\tx\\\\.\n2\t\\\\.\n\\.\n';
  const b = 'COPY "public"."b" (id) FROM stdin;\n\\.\n';
  const whole = header + a + b;
  await check([whole], ["public.a", "public.b"]);
  // Every split point, including inside the end-of-data line.
  for (let i = 1; i < whole.length; i++)
    await check([whole.slice(0, i), whole.slice(i)], ["public.a", "public.b"]);
  // A long row is not mistaken for the end, and is not kept in memory.
  await check([
    header,
    'COPY "public"."a" (id) FROM stdin;\n',
    "x".repeat(5_000_000),
    "\\.\n",
    "\n\\.\n",
  ]);
  for (const [parts, expected] of [
    [[header + a], ["public.a", "public.b"]],
    [[header + b + a], ["public.a", "public.b"]],
    [[header + a + b + "SELECT 1;\n"], undefined],
    [[a + b], undefined],
    [[header + 'COPY "public"."a" (id) FROM stdin;\n1\n'], undefined],
    [[header + "COPY public.a (id) FROM stdin;\n\\.\n"], undefined],
    [[whole.slice(0, -1)], undefined],
  ] as [string[], string[] | undefined][])
    await expect(check(parts, expected)).rejects.toThrow();
  expect(() => planScript("not-a-snapshot", [], 1)).toThrow();
});
test("ordered table plans: one stream reads the whole table; several split the key at sampled values", () => {
  const snapshotId = "00000003-0000001B-1";
  const single = planScript(snapshotId, [{ table: "public.a", key: ["order", "id"] }], 1);
  expect(single).toContain(`SET TRANSACTION SNAPSHOT '${snapshotId}';`);
  expect(single).not.toContain("TABLESAMPLE");
  // DDL queued on an ordered table fails the plan at once instead of waiting.
  expect(single).toContain('LOCK TABLE ONLY "public"."a" IN ACCESS SHARE MODE NOWAIT;');
  const split = planScript(
    snapshotId,
    [
      { table: "public.a", key: ["order", "id"] },
      // Key columns named like the plan's own aliases.
      { table: "public.b", key: ["rank", "total", "r", "n", "bound"] },
    ],
    4,
  );
  expect(split).toContain(
    'LOCK TABLE ONLY "public"."a", ONLY "public"."b" IN ACCESS SHARE MODE NOWAIT;',
  );
  // Sampled only when every key column is NOT NULL, ordered by the key.
  expect(split).toContain("attnotnull AND attname IN ('order', 'id')");
  expect(split).toContain('row_number() OVER (ORDER BY "order", "id") AS "R"');
  expect(split).toContain(
    'row_number() OVER (ORDER BY "rank", "total", "r", "n", "bound") AS "R", count(*) OVER () AS "N"',
  );
  expect(split).toContain('WHERE "R" % greatest("N" / :ranges, 1) = 0');
  expect(split).not.toMatch(/\b(?:rank|total) %/);
  expect(split).toContain("TABLESAMPLE SYSTEM (:sample)");
  // Names, types and values leave the database as hex of their bytes.
  expect(split).toContain(`encode(convert_to("order"::text, :'encoding'), 'hex')`);
  // Key types keep their modifiers (character(2), not character).
  expect(split).toContain(
    `encode(convert_to(format_type(atttypid, atttypmod), :'encoding'), 'hex')`,
  );
  expect(split).not.toContain("format_type(atttypid, NULL)");
  expect(split).toContain(
    "SELECT format_type(atttypid, atttypmod) AS key_type_1 FROM pg_attribute WHERE attrelid = '\"public\".\"a\"'::regclass AND attnum > 0 AND NOT attisdropped AND attname = 'id' \\gset",
  );
  // Every boundary must read back as the sampled key, or one stream.
  expect(split).toContain(
    'coalesce(bool_and(ROW("order"::text::@key_type_0, "id"::text::@key_type_1) IS NOT DISTINCT FROM ROW("order", "id")), true) AS exact'.replaceAll(
      "@",
      ":",
    ),
  );
  expect(split).toContain("'lossy' AS single");
  // Each table's line is bounded by its share of the plan's output limit.
  expect(split).toContain(`> ${Math.floor(PLAN_OUTPUT_LIMIT / 3) - 1024} AS oversized`);
  expect(split).toContain("'size' AS single");
  expect(split).toContain("'nullable' AS single");
  // Both say whether a unique index on NOT NULL key columns identifies each row.
  for (const script of [single, split])
    expect(script).toContain("i.indisunique AND i.indpred IS NULL AND i.indexprs IS NULL");
  expect(() => planScript(snapshotId, [], 0)).toThrow();

  const h = (text: string) => Buffer.from(text).toString("hex");
  const tables = [
    { table: "public.a", key: ["order", "id"] },
    { table: "public.b", key: ["id"] },
  ];
  const { header, plans } = parsePlan(
    [
      "SET client_encoding = 'UTF8';",
      JSON.stringify({
        columns: h('"order", id, "bødy"'),
        types: [h("integer"), h("text")],
        bounds: [
          [h("1"), h("å7")],
          [h("1"), h("å7")],
          [h("3"), ""],
        ],
        unique: true,
        single: null,
      }),
      // A column name in a single-byte encoding: bytes pass through untouched.
      JSON.stringify({ columns: "e9", types: [], bounds: [], unique: false, single: "nullable" }),
      "",
    ].join("\n"),
    tables,
  );
  expect(header).toBe("SET client_encoding = 'UTF8';");
  expect(plans.map((plan) => [plan.unique, plan.single])).toEqual([
    [true, null],
    [false, "nullable"],
  ]);
  // Equal boundaries collapse; the ranges cover the key space once, in order.
  expect(plans[0]!.bounds.map((bound) => bound.map(String))).toEqual([
    ["1", "å7"],
    ["3", ""],
  ]);
  const copyLine = (script: Buffer) =>
    script
      .toString()
      .split("\n")
      .find((line) => line.startsWith("COPY"));
  const bound = (number: string, text: string) =>
    `(convert_from(decode('${h(number)}', 'hex'), 'UTF8')::integer, convert_from(decode('${h(text)}', 'hex'), 'UTF8')::text)`;
  expect(rangeScripts(snapshotId, plans[0]!).map(copyLine)).toEqual([
    `COPY (SELECT "order", id, "bødy" FROM ONLY "public"."a" WHERE ("order", "id") < ${bound("1", "å7")} ORDER BY "order", "id") TO STDOUT;`,
    `COPY (SELECT "order", id, "bødy" FROM ONLY "public"."a" WHERE ("order", "id") >= ${bound("1", "å7")} AND ("order", "id") < ${bound("3", "")} ORDER BY "order", "id") TO STDOUT;`,
    `COPY (SELECT "order", id, "bødy" FROM ONLY "public"."a" WHERE ("order", "id") >= ${bound("3", "")} ORDER BY "order", "id") TO STDOUT;`,
  ]);
  const [first] = rangeScripts(snapshotId, plans[0]!);
  expect(first!.toString()).toContain("SET enable_sort = off;");
  expect(first!.toString()).toContain('LOCK TABLE ONLY "public"."a" IN ACCESS SHARE MODE NOWAIT;');
  // Every byte outside the stored names is ASCII.
  expect(
    rangeScripts(snapshotId, plans[0]!).every((s) =>
      /^[\x00-\x7f]*$/.test(s.toString().replace('"bødy"', "")),
    ),
  ).toBe(true);
  expect(rangeScripts(snapshotId, plans[1]!).map(copyLine)).toEqual([
    'COPY (SELECT \ufffd FROM ONLY "public"."b" ORDER BY "id") TO STDOUT;',
  ]);
  expect(rangeScripts(snapshotId, plans[1]!)[0]!.includes(Buffer.from([0x20, 0xe9, 0x20]))).toBe(
    true,
  );
  expect(tableLines(plans[0]!).start.toString()).toBe(
    'COPY "public"."a" ("order", id, "bødy") FROM stdin;\n',
  );
  expect(tableLines(plans[1]!).start).toEqual(
    Buffer.concat([
      Buffer.from('COPY "public"."b" ('),
      Buffer.from([0xe9]),
      Buffer.from(") FROM stdin;\n"),
    ]),
  );
  expect(tableLines(plans[0]!).end.toString()).toBe("\\.\n");
  const plan = (b: object) =>
    `SET client_encoding = 'UTF8';\n${JSON.stringify({ columns: h("id"), types: [h("integer")], bounds: [[h("1")]], unique: true, single: null, ...b })}\n{"columns":"6964","types":[],"bounds":[],"unique":true,"single":null}\n`;
  for (const output of [
    "SET client_encoding = 'UTF8';\n",
    "nope\n{}\n{}\n",
    // Decoded text instead of hex.
    plan({ columns: '"bødy"' }),
    `SET client_encoding = 'UTF8';\n{"columns":"å","types":[],"bounds":[],"unique":true,"single":null}\n{"columns":"6964","types":[],"bounds":[],"unique":true,"single":null}\n`,
    plan({ columns: "0a" }),
    plan({ bounds: [["zz"]] }),
    plan({ bounds: [[h("1"), h("2")]] }),
    plan({ bounds: ["31"] }),
    plan({ types: [] }),
    plan({ unique: undefined }),
    plan({ single: "other" }),
  ])
    expect(() => parsePlan(output, tables)).toThrow();
});
test("collected output is decoded once, so characters split across chunks survive", async () => {
  // Chunks arrive in even sizes, so after one ASCII byte every boundary splits a character.
  const text = `a${"å".repeat(300_000)}`;
  const writer = {
    binary: process.execPath,
    args: ["-e", `process.stdout.write("a" + "å".repeat(300000))`],
  };
  expect(await runCommands([writer], { collect: true })).toBe(text);
  await expect(runCommands([writer], { collect: true, limit: 1000 })).rejects.toThrow();
  // Input reaches the command without a file.
  expect(
    await runCommands([{ binary: "cat", args: [], input: Buffer.from(text) }], { collect: true }),
  ).toBe(text);
});
test("streams is one database-level setting", () => {
  const db = (patch: object) =>
    parseConfig({
      ...config,
      databases: [
        {
          name: "app",
          service: "app",
          orderedTables: [{ table: "public.a", key: ["id"] }],
          ...patch,
        },
      ],
    }).databases[0]!;
  expect(db({}).streams).toBe(1);
  expect(db({ streams: 6 }).streams).toBe(6);
  for (const patch of [
    { streams: 0 },
    { streams: 33 },
    { streams: 2.5 },
    { streams: "6" },
    { orderedTables: [{ table: "public.a", key: ["id"], streams: 2 }] },
  ])
    expect(() => db(patch)).toThrow();
});
test("a failed consumer stops every running range read at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ordered-cancel-"));
  try {
    const blocked = {
      binary: "sh",
      args: ["-c", `echo $$ >> '${dir}/pids'; exec sleep 5`],
    };
    const started = Date.now();
    await expect(
      fanout(
        joinInOrder([Buffer.from("SET client_encoding = 'UTF8';\n"), blocked, blocked], 2, 1024),
        [{ binary: "sh", args: ["-c", "sleep 0.15; exit 3"] }],
        [tablesCheck()],
      ),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1500);
    const pids = readFileSync(join(dir, "pids"), "utf8").trim().split("\n").map(Number);
    expect(pids.length).toBe(2);
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
    // Destroying the stream directly also stops its commands before it closes.
    const stream = joinInOrder([blocked, blocked], 2, 1024);
    stream.resume();
    await new Promise((resolve) => setTimeout(resolve, 200));
    const closed = new Promise((resolve) => stream.on("close", resolve));
    const destroyedAt = Date.now();
    stream.destroy();
    await closed;
    expect(Date.now() - destroyedAt).toBeLessThan(1000);
    const all = readFileSync(join(dir, "pids"), "utf8").trim().split("\n").map(Number);
    expect(all.length).toBe(4);
    for (const pid of all) expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("a reader that stops early is fine, but its writer must still succeed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "opengeni-early-reader-"));
  const output = join(directory, "output");
  const sh = (script: string): Command => ({ binary: "sh", args: ["-c", script] });
  // Commits what it was given only when told to, as psql does.
  const target = sh(`if grep -q COMMIT; then echo committed; else echo partial; fi > '${output}'`);
  const early = sh("head -c 5");
  const megabytes = "head -c 5000000 /dev/zero";
  const groups: Record<string, (writer: Command, reader: Command) => Promise<unknown>> = {
    run: (writer, reader) => runCommands([writer, reader]),
    fanout: (writer, reader) => fanout(writer, [reader]),
    concatenate: (writer, reader) =>
      concatenate([[writer, reader], Buffer.from("\nCOMMIT;\n")], target),
  };
  try {
    for (const group of Object.values(groups)) {
      rmSync(output, { force: true });
      // The writer's whole output is read, so it never sees a closed output:
      // it would end on SIGPIPE, or exit 9 here as restic exits 1.
      await group(sh(megabytes), early);
      await group(sh(`trap '' PIPE; ${megabytes} || exit 9`), early);
      if (group === groups.concatenate) expect(readFileSync(output, "utf8")).toBe("committed\n");
      rmSync(output, { force: true });
      // Failures after the reader has all it needs and has exited 0.
      await expect(group(sh(`${megabytes}; exit 1`), early)).rejects.toThrow("sh failed (1)");
      await expect(group(sh(`${megabytes}; kill -9 $$`), early)).rejects.toThrow(
        "sh failed (SIGKILL)",
      );
      // Output cut short: the writer's failure is reported, not the reader's.
      await expect(group(sh("printf part; exit 4"), sh("cat; exit 3"))).rejects.toThrow(
        "sh failed (4)",
      );
      // The reader's own failure counts, and stops a writer that would never end.
      await expect(group(sh("exec cat /dev/zero"), sh("exit 3"))).rejects.toThrow("sh failed (3)");
      expect(existsSync(output) ? readFileSync(output, "utf8") : "").not.toContain("committed");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test("a reader gets the last bytes and the end only from a writer that succeeded", async () => {
  const directory = mkdtempSync(join(tmpdir(), "opengeni-held-end-"));
  try {
    const seen = join(directory, "seen");
    // Writes twice, all of it, and only then fails.
    const writer = (status: number): Command => ({
      binary: "sh",
      args: ["-c", `printf first; sleep 0.3; printf last; sleep 0.3; exit ${status}`],
    });
    // Notes the last bytes and the end of its input, as a database would commit on them.
    const reader: Command = {
      binary: process.execPath,
      args: [
        "-e",
        `const { appendFileSync } = require("node:fs");
         process.stdin.on("data", (d) => appendFileSync(process.argv[1], String(d)));
         process.stdin.on("end", () => appendFileSync(process.argv[1], "|end"));`,
        seen,
      ],
    };
    writeFileSync(seen, "");
    await expect(runCommands([writer(1), reader])).rejects.toThrow("sh failed (1)");
    expect(["", "first"]).toContain(readFileSync(seen, "utf8"));
    writeFileSync(seen, "");
    await runCommands([writer(0), reader]);
    expect(readFileSync(seen, "utf8")).toBe("firstlast|end");
    // In-process checks too: the writer's failure is reported, not a stream cut short.
    const header = "SET client_encoding = 'UTF8';";
    await expect(
      runCommands([{ binary: "sh", args: ["-c", `echo "${header}"; echo COPY; exit 6`] }], {
        output: tablesCheck(),
      }),
    ).rejects.toThrow("sh failed (6)");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test("a failed command reports its own message without secrets, and only when it can redact it", async () => {
  const secrets = redactor(
    {
      AWS_SECRET_ACCESS_KEY: "s3cr3t/+key",
      RESTIC_PASSWORD_FILE: "/etc/restic-password",
      PATH: "/usr/bin",
    },
    ["repository password\n", "", "eu"],
  );
  const failing = (script: string): Command => ({
    binary: "sh",
    args: ["-c", script],
    redact: secrets,
  });
  const message = async (command: Command) =>
    runCommands([command]).then(
      () => "",
      (error: Error) => error.message,
    );
  expect(
    await message(
      failing(
        "echo 'Load(<data/1f2e>) failed: ciphertext verification failed' >&2; echo 'Fatal: stopped' >&2; exit 1",
      ),
    ),
  ).toBe("sh failed (1): Load(<data/1f2e>) failed: ciphertext verification failed; Fatal: stopped");
  expect(await message({ binary: "sh", args: ["-c", "echo detail >&2; exit 1"] })).toBe(
    "sh failed (1)",
  );
  // Only the end of a long message.
  const long = await message(
    failing(
      "i=0; while [ $i -lt 4000 ]; do echo 'key s3cr3t/+key in eu'; i=$((i+1)); done >&2; exit 1",
    ),
  );
  expect(long.length).toBeLessThan(2100);
  expect(long).not.toContain("3t/+key");
  expect(long).toEndWith("key *** in eu");
  // The kept 64 KB start inside the secret; that half line is dropped.
  expect(
    await message(
      failing(
        "{ printf 's3cr3t/+key'; head -c 65515 /dev/zero | tr '\\0' '\\n'; echo 'Fatal: stopped'; } >&2; exit 1",
      ),
    ),
  ).toBe("sh failed (1): Fatal: stopped");
  expect(
    secrets(
      [
        "open s3cr3t%2F%2Bkey with repository password from /etc/restic-password",
        "Get https://user:pa:ss@storage.example/bucket/data?X-Amz-Signature=abc&sig=def: timeout",
        "Authorization: AWS4-HMAC-SHA256 Credential=AKIA/20261225, Signature=0011",
      ].join("\n"),
    ),
  ).toBe(
    [
      "open *** with *** from /etc/restic-password",
      "Get https://***@storage.example/bucket/data?*** timeout",
      "Authorization: AWS4-HMAC-SHA256 ***",
    ].join("\n"),
  );
});
test("ordered joins outputs in order, pauses waiting ones at the limit, and fails on any failed part", async () => {
  const read = async (stream: NodeJS.ReadableStream) => {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString();
  };
  // Later parts finish first; the output still follows the parts' order.
  const part = (text: string, delay: number) => ({
    binary: "sh",
    args: ["-c", `sleep ${delay}; printf '%s' "$0"`, text],
  });
  expect(
    await read(
      joinInOrder(
        [
          Buffer.from("<"),
          part("a", 0.3),
          part("b", 0.1),
          Buffer.from("|"),
          part("c", 0),
          Buffer.from(">"),
        ],
        2,
        4,
      ),
    ),
  ).toBe("<ab|c>");
  // A waiting part larger than the limit is paused, not lost.
  const big = { binary: "sh", args: ["-c", "head -c 300000 /dev/zero | tr '\\0' x"] };
  const out = await read(joinInOrder([part("a", 0.2), big, big], 3, 1024));
  expect(out.length).toBe(600001);
  expect(out.startsWith("ax")).toBe(true);
  await expect(
    read(
      joinInOrder([part("a", 0.1), { binary: "sh", args: ["-c", "exit 3"] }, part("c", 0)], 2, 4),
    ),
  ).rejects.toThrow();
  expect(() => joinInOrder([], 0, 1)).toThrow();
});
test("storage environment file is literal and keeps restic settings out", () => {
  expect(parseEnvironment("# comment\nAWS_ACCESS_KEY_ID=id\nAWS_SECRET_ACCESS_KEY=a=b\n")).toEqual({
    AWS_ACCESS_KEY_ID: "id",
    AWS_SECRET_ACCESS_KEY: "a=b",
  });
  expect(() => parseEnvironment("RESTIC_PASSWORD=x")).toThrow();
  expect(() => parseEnvironment("not a pair")).toThrow();
});
test("a run is complete only with every expected file tagged complete", () => {
  const runs = groupRuns(
    [
      snapshot("a", "app.dump", "2026-10-05T01:15:00Z"),
      snapshot("a", "workflow.dump", "2026-10-05T03:00:00Z"),
      snapshot("a", "roles.sql", "2026-10-05T03:01:00Z"),
      snapshot("b", "app.dump", "2026-10-06T01:15:00Z"),
      snapshot("b", "workflow.dump", "2026-10-06T03:00:00Z", false),
      snapshot("b", "roles.sql", "2026-10-06T03:01:00Z"),
      { ...snapshot("c", "app.dump", "2026-10-07T01:15:00Z"), hostname: "other" },
    ],
    config,
  );
  expect(runs.map((r) => [r.id, r.complete, r.files.length])).toEqual([
    ["b", false, 3],
    ["a", true, 3],
  ]);
  expect(runs[1]!.files.map((f) => f.name)).toEqual(["app.dump", "workflow.dump", "roles.sql"]);
});
test("retention keeps the newest run per day and per week, in the configured time zone", () => {
  const runs = [
    completeRun("sun-late", "2026-10-11T22:30:00Z"), // Monday 00:30 in Oslo
    completeRun("sun", "2026-10-11T01:15:00Z"),
    completeRun("sat", "2026-10-10T01:15:00Z"),
    completeRun("earlier-sat", "2026-10-10T00:15:00Z"),
    completeRun("previous-week", "2026-10-03T01:15:00Z"),
    completeRun("old", "2026-09-01T01:15:00Z"),
    { ...completeRun("failed", "2026-10-11T23:00:00Z"), complete: false },
  ];
  const keep = retainedRuns(runs, { ...config, retention: { daily: 2, weekly: 2 } });
  expect([...keep].sort()).toEqual(["sun", "sun-late"]);
  const weekly = retainedRuns(runs, { ...config, retention: { daily: 1, weekly: 3 } });
  expect([...weekly].sort()).toEqual(["previous-week", "sun", "sun-late"]);
  expect(weekStart(new Date("2026-10-11T21:59:00Z"), config.timeZone)).toBe("2026-10-05");
  expect(weekStart(new Date("2026-10-11T22:00:00Z"), config.timeZone)).toBe("2026-10-12");
});
test("freshness rejects missing, stale and future points", () => {
  const run = completeRun("a", "2026-10-10T01:15:00Z");
  expect(checkAge(run, new Date("2026-10-10T12:00:00Z"))).toBe(run);
  expect(() => checkAge(undefined)).toThrow();
  expect(() => checkAge(run, new Date("2026-10-12T12:00:00Z"))).toThrow();
  expect(() => checkAge(run, new Date("2026-10-09T12:00:00Z"))).toThrow();
});

const resticAvailable = spawnSync("restic", ["version"]).status === 0;
(resticAvailable ? test : test.skip)(
  "full CLI against a real restic repository: failed runs leave no point, retention, restore isolation",
  () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-backup-test-"));
    try {
      const bin = join(root, "bin"),
        state = join(root, "state");
      mkdirSync(bin);
      for (const name of ["pg_dump", "pg_dumpall", "pg_restore", "psql"]) {
        writeFileSync(
          join(bin, name),
          `#!${process.execPath}\n${readFileSync(new URL("./fixtures/tool.ts", import.meta.url), "utf8")}`,
        );
        chmodSync(join(bin, name), 0o755);
      }
      writeFileSync(join(root, "password"), "fixture password\n", { mode: 0o600 });
      writeFileSync(join(root, "storage.env"), "FIXTURE_STORAGE=1\n", { mode: 0o600 });
      writeFileSync(
        join(root, "config.json"),
        JSON.stringify({
          ...config,
          repository: join(root, "repository"),
          passwordFile: join(root, "password"),
          environmentFile: join(root, "storage.env"),
          stateDirectory: state,
        }),
      );
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MOCK_ROOT: root };
      const invoke = (mode: string, failure = "", extra: string[] = []) =>
        spawnSync(
          process.execPath,
          [
            join(import.meta.dir, "../backup.ts"),
            mode,
            "--config",
            join(root, "config.json"),
            ...extra,
          ],
          { env: { ...env, MOCK_FAILURE: failure }, encoding: "utf8" },
        );
      const list = () => JSON.parse(invoke("list").stdout) as Run[];

      const missing = invoke("run");
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toContain("run `init` once");
      expect(invoke("init").status).toBe(0);
      expect(invoke("init").status).not.toBe(0);

      const first = invoke("run");
      expect(first.stderr).toBe("");
      expect(first.status).toBe(0);
      const [initial] = list();
      expect(initial!.complete).toBe(true);
      expect(initial!.files.map((f) => f.name)).toEqual(["app.dump", "workflow.dump", "roles.sql"]);
      expect(invoke("check").status).toBe(0);
      expect(invoke("verify").status).toBe(0);

      for (const failure of ["dump", "parse"]) {
        expect(invoke("run", failure).status).not.toBe(0);
        const runs = list();
        expect(runs).toHaveLength(1);
        expect(runs[0]!.id).toBe(initial!.id);
      }

      // Same local day: the newer run replaces the older one.
      const second = invoke("run");
      expect(second.status).toBe(0);
      const summary = JSON.parse(second.stdout.trim().split("\n").at(-1)!) as {
        run: string;
        forgottenRuns: number;
      };
      expect(summary.forgottenRuns).toBe(1);
      expect(list().map((r) => r.id)).toEqual([summary.run]);

      const restoreArgs = [
        "--database",
        "app",
        "--target-service",
        "recovery",
        "--confirm-restore",
      ];
      expect(invoke("restore", "", restoreArgs).status).toBe(0);
      expect(invoke("restore", "", ["--run", summary.run, ...restoreArgs]).status).toBe(0);
      expect(invoke("restore", "", ["--run", initial!.id, ...restoreArgs]).status).not.toBe(0);
      expect(invoke("restore", "nonempty-target", restoreArgs).status).not.toBe(0);
      expect(invoke("restore", "restore", restoreArgs).status).not.toBe(0);
      expect(
        invoke(
          "restore",
          "",
          restoreArgs.map((x) => (x === "recovery" ? "app" : x)),
        ).status,
      ).not.toBe(0);
      expect(invoke("restore", "", restoreArgs.slice(0, -1)).status).not.toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120000,
);

test("metrics render every family with escaped labels and skip unknown values", () => {
  const text = renderMetrics({
    success: { run: 100, verify: 90 },
    failure: { check: 95 },
    lastRun: {
      run: "r1",
      finishedAt: 100,
      durationSeconds: 12.5,
      files: [
        { name: "app.dump", bytes: 1000, added: 10, addedPacked: 4 },
        { name: 'odd"name', bytes: 5, added: 5 },
      ],
      databases: [
        {
          name: "app",
          bytes: 2000,
          relations: [{ relation: "public.t", heap: 1, toast: 2, indexes: 3 }],
        },
      ],
    },
  });
  expect(text).toContain('opengeni_backup_last_success_timestamp_seconds{command="run"} 100');
  expect(text).toContain('opengeni_backup_last_failure_timestamp_seconds{command="check"} 95');
  expect(text).toContain('opengeni_backup_file_added_packed_bytes{file="app.dump"} 4');
  expect(text).not.toContain('opengeni_backup_file_added_packed_bytes{file="odd');
  expect(text).toContain('opengeni_backup_file_bytes{file="odd\\"name"} 5');
  expect(text).toContain(
    'opengeni_backup_relation_bytes{database="app",relation="public.t",part="toast"} 2',
  );
  expect(text).not.toContain("opengeni_backup_repository_bytes");
  expect(renderMetrics({ success: {}, failure: {} })).toBe("");
  expect(parseRelationSizes("public.a\t1\t2\t3\n")).toEqual([
    { relation: "public.a", heap: 1, toast: 2, indexes: 3 },
  ]);
  expect(() => parseRelationSizes("public.a\t1\tx\t3")).toThrow();
});
test("under a private umask the metrics file stays readable to a scraper and the state private", async () => {
  const root = mkdtempSync(join(tmpdir(), "opengeni-backup-metrics-mode-"));
  const previous = process.umask(0o077);
  try {
    const metricsFile = join(root, "backup.prom");
    await recordMetrics({
      stateDirectory: root,
      metricsFile,
      command: "check",
      outcome: "success",
      at: 100,
    });
    expect(readFileSync(metricsFile, "utf8")).toContain(
      'opengeni_backup_last_success_timestamp_seconds{command="check"} 100',
    );
    expect(statSync(metricsFile).mode & 0o777).toBe(0o644);
    const state = join(root, "metrics-state.json");
    expect(statSync(state).mode & 0o777).toBe(0o600);
  } finally {
    process.umask(previous);
    rmSync(root, { recursive: true, force: true });
  }
});

(resticAvailable ? test : test.skip)(
  "metrics file records each command's outcome, the run's churn and the database footprint",
  () => {
    const root = mkdtempSync(join(tmpdir(), "opengeni-backup-metrics-"));
    try {
      const bin = join(root, "bin"),
        state = join(root, "state"),
        metricsFile = join(root, "backup.prom");
      mkdirSync(bin);
      for (const name of ["pg_dump", "pg_dumpall", "pg_restore", "psql"]) {
        writeFileSync(
          join(bin, name),
          `#!${process.execPath}\n${readFileSync(new URL("./fixtures/tool.ts", import.meta.url), "utf8")}`,
        );
        chmodSync(join(bin, name), 0o755);
      }
      writeFileSync(join(root, "password"), "fixture password\n", { mode: 0o600 });
      writeFileSync(
        join(root, "config.json"),
        JSON.stringify({
          ...config,
          repository: join(root, "repository"),
          passwordFile: join(root, "password"),
          stateDirectory: state,
          metricsFile,
        }),
      );
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MOCK_ROOT: root };
      const invoke = (mode: string, failure = "") =>
        spawnSync(
          process.execPath,
          [join(import.meta.dir, "../backup.ts"), mode, "--config", join(root, "config.json")],
          { env: { ...env, MOCK_FAILURE: failure }, encoding: "utf8" },
        );
      expect(invoke("init").status).toBe(0);
      const ran = invoke("run");
      expect(ran.stderr).toBe("");
      expect(ran.status).toBe(0);
      const afterRun = readFileSync(metricsFile, "utf8");
      expect(afterRun).toMatch(
        /opengeni_backup_last_success_timestamp_seconds\{command="run"\} \d/,
      );
      expect(afterRun).toMatch(/opengeni_backup_file_added_packed_bytes\{file="app.dump"\} \d+/);
      expect(afterRun).toContain('opengeni_backup_database_bytes{database="app"} 123456');
      expect(afterRun).toContain(
        'opengeni_backup_relation_bytes{database="workflow",relation="public.events",part="toast"} 2000',
      );
      expect(afterRun).toMatch(/opengeni_backup_repository_bytes \d+/);
      // A failed run keeps the last complete run's numbers and records the failure.
      expect(invoke("run", "dump").status).not.toBe(0);
      expect(invoke("verify").status).toBe(0);
      const afterFailure = readFileSync(metricsFile, "utf8");
      expect(afterFailure).toMatch(
        /opengeni_backup_last_failure_timestamp_seconds\{command="run"\} \d/,
      );
      expect(afterFailure).toMatch(
        /opengeni_backup_last_success_timestamp_seconds\{command="verify"\} \d/,
      );
      expect(afterFailure).toContain('opengeni_backup_database_bytes{database="app"} 123456');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120000,
);
