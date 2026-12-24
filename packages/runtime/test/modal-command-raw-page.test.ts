import { expect, test } from "bun:test";
import type { ModalRouterProviderCommand } from "@opengeni/contracts";
import type { ModalRawOutputPage } from "@opengeni/runtime/sandbox";
import { collectModalRawOutputPage } from "../src/sandbox/providers/modal-command-raw-page";

function cursor(): ModalRouterProviderCommand {
  return {
    kind: "modal-router-v1",
    sandboxId: "sb-original",
    taskId: "task-original",
    execId: "11111111-1111-4111-8111-111111111111",
    streams: {
      stdout: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
      stderr: { byteOffset: 0, utf8Remainder: "", eof: false, exitCode: null },
    },
  };
}

/** The output of a page: what its raw bytes decode to from the cursor they were read at. */
function decoded(raw: ModalRawOutputPage) {
  return collectModalRawOutputPage(raw.expected, raw.streams, raw.exit).output;
}

function page(
  expected = cursor(),
  stdout: number[] = [],
  stderr: number[] = [],
  eof = false,
  code: number | null = null,
): ModalRawOutputPage {
  return collectModalRawOutputPage(
    expected,
    {
      stdout: { bytes: Uint8Array.from(stdout), eof },
      stderr: { bytes: Uint8Array.from(stderr), eof },
    },
    { source: "router_poll", code },
  ).raw;
}

test("raw split E2 82 plus AC advances each stream by its own received bytes", () => {
  const initial = cursor();
  const first = page(initial, [0xe2, 0x82], [0x41]);
  const partial = decoded(first);
  expect(partial.chunks.map((chunk) => [chunk.stream, chunk.text])).toEqual([["stderr", "A"]]);
  expect(partial.command.streams.stdout).toEqual({
    byteOffset: 2,
    utf8Remainder: "4oI=",
    eof: false,
    exitCode: null,
  });
  expect(partial.command.streams.stderr.byteOffset).toBe(1);
  const second = page(partial.command, [0xac], [], true, 0);
  const completed = decoded(second);
  expect(completed.chunks.map((chunk) => [chunk.stream, chunk.text])).toEqual([["stdout", "€"]]);
  expect(completed.command.streams.stdout.byteOffset).toBe(3);
  expect(completed.command.streams.stderr.byteOffset).toBe(1);
  expect(completed.command.streams.stdout.utf8Remainder).toBe("");
  expect(completed.exitCode).toBe(0);
  expect(initial).toEqual(cursor());
});

test("incomplete EOF flush emits replacement, never a missing AC byte", () => {
  const expected = cursor();
  expected.streams.stdout.byteOffset = 2;
  expected.streams.stdout.utf8Remainder = "4oI=";
  const output = decoded(page(expected, [], [], true, 0));
  expect(output.chunks.map((chunk) => chunk.text)).toEqual(["�"]);
  expect(output.command.streams.stdout.byteOffset).toBe(2);
  expect(output.command.streams.stdout.utf8Remainder).toBe("");
});

test.each([
  [[0xff, 0xfe], "��"],
  [[0xe2, 0x28, 0xa1], "�(�"],
] as const)("invalid UTF-8 is reduced from raw bytes %j", (bytes, text) => {
  const expected = cursor();
  const output = decoded(page(expected, [...bytes], [], true, 0));
  expect(output.chunks.map((chunk) => chunk.text)).toEqual([text]);
  expect(output.command.streams.stdout.byteOffset).toBe(bytes.length);
});

test("empty first EOF cannot introduce decoded text", () => {
  const expected = cursor();
  const raw = page(expected, [], [], true, 0);
  expect(decoded(raw).chunks).toEqual([]);
});

test("asymmetric EOF keeps process exit separate from fully drained output", () => {
  const expected = cursor();
  const raw = collectModalRawOutputPage(
    expected,
    {
      stdout: { bytes: Buffer.from("out"), eof: true },
      stderr: { bytes: Buffer.from("err"), eof: false },
    },
    { source: "router_poll", code: 7 },
  ).raw;
  const output = decoded(raw);
  expect(output.exitCode).toBeNull();
  expect(output.providerExited).toBe(true);
  expect(output.command.streams.stdout.exitCode).toBe(7);
  expect(output.command.streams.stderr.exitCode).toBeNull();
});

test("construction snapshots input bytes and expected cursor without authenticating them", () => {
  const expected = cursor();
  const bytes = Buffer.from("A");
  const raw = collectModalRawOutputPage(
    expected,
    {
      stdout: { bytes, eof: false },
      stderr: { bytes: Buffer.alloc(0), eof: false },
    },
    { source: "router_poll", code: null },
  ).raw;
  bytes[0] = 0x42;
  expected.streams.stdout.byteOffset = 99;
  expect(raw.streams.stdout.bytes[0]).toBe(0x41);
  expect(raw.expected.streams.stdout.byteOffset).toBe(0);
  expect(decoded(raw).chunks[0]?.text).toBe("A");
});
