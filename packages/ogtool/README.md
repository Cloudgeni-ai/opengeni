# `@opengeni/ogtool`

Managed sandboxes receive the CLI and ESM client from the exact worker release,
independently of their baked image. Per-command `PATH` selects the delivered CLI;
`OPENGENI_CODEMODE_CLIENT_MODULE` selects the matching module for persistent Bun
programs:

```ts
const { tools, openGeni } = await import(process.env.OPENGENI_CODEMODE_CLIENT_MODULE!);
```

Do not bypass these selections with `/usr/local/bin/ogtool` or an image-baked
`@opengeni/codemode` import. The immutable client directory is content-addressed;
transfer and reuse verify every byte. Missing build assets or unavailable file
ingress fail setup with an actionable error, never by accepting a different
catalog digest, installing `latest`, or replacing a warm sandbox. Catalog and
operation requests still use the same attempt bearer and public journal.

`ogtool` is the bundled command-line wrapper for one exact Opengeni execution attempt's Codemode
surface. It uses the same `@opengeni/codemode` client and frozen tool catalog as Bun programs;
it does not rediscover or proxy MCP servers. Stock Opengeni sandbox images include this exact
package CLI. Custom rigs can run the same release-coherent artifact with Bun.

```sh
bun x -p @opengeni/ogtool@<version> ogtool list
bun x -p @opengeni/ogtool@<version> ogtool call <tool-path> '{"key":"value"}'
bun x -p @opengeni/ogtool@<version> ogtool declarations opengeni-codemode.d.ts
```

Always replace `<version>` with the exact version in the deployment BOM; do not silently track
`latest` in a production image. An embedding host may expose that pinned spec through
`OPENGENI_OGTOOL_PACKAGE_SPEC`.

The CLI reads `OPENGENI_CODEMODE_URL` plus either the bearer in
`OPENGENI_CODEMODE_TOKEN` or its path in `OPENGENI_CODEMODE_TOKEN_FILE`. Managed sandboxes use
the protected file and reread it for every request. Connected Machines receive the direct bearer
only in the exact agent command's child environment; it is not installed machine-wide or written
to disk. `ogtool doctor` reports the selected delivery mode without printing the token.

Commands:

- `ogtool list` — all authorized callable paths and short descriptions, one tool per line
- `ogtool list --json` — compact JSON with `catalogDigest`, `total`, `offset`, `nextOffset`, and `tools: [{path, description}]`
- `ogtool list [--json] [--query <substring>] [--limit <1..100>] [--offset <integer>]`
- `ogtool list --full` — the previous full catalog JSON, including identity and schemas
- `ogtool show <tool-path-or-model-name> [<name>...]` — details and schemas as JSON, one tool or several
- `ogtool call <tool-path-or-model-name> [json-object | @file | -] [--full] [--save-image <path>]` — the tool result as JSON. Arguments come inline, from a file with `@path`, or from stdin with `-`; use a file or stdin for large ones. A text block that only repeats `structuredContent` as JSON is omitted, so the payload prints once; prose, differing text, annotated text, and non-text blocks stay. Image blocks (such as a browser screenshot) are written to private temporary files and printed as `{type, mimeType, path, sizeBytes}` instead of base64; `--save-image` saves the result's single image at that path (never overwriting). `--full` prints the exact result. A `--save-image` path that already exists is refused before anything is called; if a call completes but its image cannot be saved, the result is still printed with `imageSaveError` (including the operation ID) and the exit code is 4, so do not repeat that call. An error result (`isError`) with `--save-image` prints as the call's answer, saves no file and exits 0, so scripts check `isError`. The native `codemode call` behaves the same.
- `ogtool read <operation-id>` — the current state of an earlier call, without waiting
- `ogtool resume <operation-id>` — wait for an earlier call to finish and print its result; it never runs the call again
- `ogtool declarations [output-file]`
- `ogtool doctor`
- `ogtool --version`

Start with `list`, then use `show docs.search` before constructing a call. Compact
descriptions collapse whitespace and use at most 160 Unicode code points, including
an ellipsis when shortened; a missing/empty description falls back to the title.
Text mode displays C0, C1, and DEL control characters as literal `\uNNNN` escapes
so descriptions and title fallbacks cannot execute terminal control sequences.
This is text-only presentation:
catalog content, query matching, and explicit JSON/full/schema output remain unchanged.
Catalog order and callable paths are preserved. Compact output contains no identities,
schemas, approval annotations, or attempt IDs. JSON includes the frozen catalog digest
so a machine caller can detect a changed catalog between pages.

Both default text and `--json` list every authorized catalog entry. There is no
aggregate stdout byte cap and no default pagination: compactness comes from omitting
per-tool schemas and shortening summaries, never dropping tools or truncating paths.
For compatibility, `--limit` accepts 1 through 100 as a strictly opt-in row limit;
`--offset` alone returns all remaining matching tools. Count/offset metadata remains
available for callers that explicitly request a slice.

`--query` is a literal, case-sensitive substring match against the callable path or
full whitespace-normalized description (title fallback), including text beyond the
displayed summary. An empty query matches all tools. `total` counts filtered matches;
`--offset` is a nonnegative safe integer within that filtered order, not the unfiltered
catalog. Follow the returned `nextOffset` when explicitly limiting rows.
Keep the query unchanged and verify the JSON
`catalogDigest` is unchanged when walking pages. `nextOffset: null` means finished.
Empty/no-match/past-end pages return no tools and no next offset; text still prints
the total/offset footer. Both `--flag value` and `--flag=value` are supported.

`--full` rejects `--json`, `--query`, `--limit`, and `--offset`, including explicitly
supplied defaults. Unknown/duplicate flags and extra arguments are errors.
`show` accepts the same exact path/model-name/identity aliases as `call`
and rejects unknown or ambiguous names. It returns the complete single-tool JSON,
including large schemas. To keep a large schema out of agent context, redirect
`ogtool show <path> > tool.json` and read only the needed file ranges; use
`ogtool declarations <output-file>` for generated TypeScript types. Existing
scripts parsing the old `list` JSON must use `list --full`.

The Connected Machine fallback, `"$OPENGENI_CODEMODE_NATIVE_CLIENT" codemode`,
supports the same `list`, `list --json`, `list --full`, and `show` discovery behavior.
It does not provide the JavaScript CLI's `declarations` command.

The HTTP client submits a caller-chosen operation id and polls the durable result. A lost response
therefore cannot silently replay a side effect. `@opengeni/ogtool` also re-exports the typed
`@opengeni/codemode` client for application code. Codemode is a projection of the attempt's one
tool authority, not a second tool or credential surface. Aborting the CLI/client wait stops only
local observation; it does not cancel a journaled server operation, which must be reconciled by the
same operation id or settled by the owning attempt lifecycle.

Calls and result reads are scoped to the same live execution attempt. Keep an agent's
attempt open while its Codemode CLI call is pending: use `command_wait` or `command_read`,
not a turn-ending `wait_for_input`. Once the attempt ends, its credentials are invalid;
a later attempt cannot read the earlier attempt's operation ID. An expired polling
credential does not prove that the operation failed or was cancelled. Inspect retained
command output and session tool receipts before issuing another call, especially a mutation.
