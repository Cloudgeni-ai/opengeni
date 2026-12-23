import type { CallModelInputFilter } from "@openai/agents";

// One-shot directive injected into the FIRST model call while the durable
// session title is absent or still the automatic fallback. Delivered through
// the authoritative instructions channel so the model reliably obeys;
// references the prefixed tool name the agent actually sees
// (opengeni__set_session_title).
export const GENESIS_TITLE_DIRECTIVE =
  "This session still needs a semantic display title. If the user's messages hold only a greeting, thanks or small talk, don't set one yet; a later turn will. Otherwise, before responding to the user, call opengeni__set_session_title once with a concise 3-7 word topic label for the actual task or subject, in the language the user writes in, then address the request normally. Write a stable noun phrase, not a quote or prefix of the user's message, and never a description of the message itself, such as its language or tone. Omit greetings, request boilerplate such as ‘I want you to’ or ‘please’, URLs, identifiers, credentials, tokens, and other sensitive values.";

/**
 * Inject the missing-title directive into exactly one model request's
 * instructions.
 * @deprecated Live execution puts the directive in the turn's operational
 * notice, a history item, so the system prompt never changes.
 */
export function oneShotGenesisTitleInputFilter(): CallModelInputFilter {
  let pending = true;
  return ({ modelData }) => {
    if (!pending) {
      return modelData;
    }
    pending = false;
    return {
      ...modelData,
      instructions: modelData.instructions
        ? `${modelData.instructions} ${GENESIS_TITLE_DIRECTIVE}`
        : GENESIS_TITLE_DIRECTIVE,
    };
  };
}

// Generic substrate prompting for programmatic tool calling (codemode). Same
// text for every host; gated per-turn by appendCodemodeInstructions on the
// presence of a minted codemode token, so it only appears when the sandbox
// exposes an attempt-scoped Codemode bearer. Stock images carry the importable
// package and ogtool; Connected Machines carry the native agent client; custom
// environments can use the exact pinned package hint.
/**
 * Directive added only when the attempt offers `code_search`. In testing the
 * tool saved cost and time on code investigation when the agent started with
 * it, so say that plainly rather than relying on the schema description.
 */
export const CODE_SEARCH_DIRECTIVE =
  "To find where something is implemented, configured or decided in the code, start with one `code_search` call (a precise question plus 6-15 likely identifiers, file-name fragments, config keys or error strings) instead of a series of separate searches and file reads. When the question asks whether something is required, enforced or the default, add a subQuestion and keywords for what could skip, bypass or override it. Use the returned passages directly instead of re-reading them. Their evidence rating covers only what the search returned, so spend follow-up searches outside those passages: other entry points to the same outcome (API routes, automatic or self-service paths), defaults, flags, exceptions and its unfollowed leads.";

export const CODEMODE_PROGRAMMATIC_DIRECTIVE =
  "Every tool in the Codemode catalog (what `ogtool list` shows) is also callable programmatically from the sandbox through the same frozen catalog, authority, credentials, policy, and execution path. Built-in sandbox tools for the shell, file patching, image viewing and terminal input are not in that catalog; inside the sandbox, use the shell and filesystem directly. Prefer Codemode for loops, polling, bulk filtering, and intermediate data within the live attempt instead of consuming your context window. Background commands keep the launching attempt's credentials; a new turn does not renew those processes. Do not leave a sleeping script or polling loop to make Codemode calls after ending your turn. For a later recheck, let the session wake, then launch a fresh command. " +
  'When $OPENGENI_CODEMODE_NATIVE_CLIENT is available, prefer the connection-bound native client even if an older `ogtool` is installed: `"$OPENGENI_CODEMODE_NATIVE_CLIENT" codemode` takes the same list, show, call, and read commands and uses the same public Codemode operation journal. Otherwise use a compatible `ogtool` from PATH (managed sandboxes put the worker-release client there for every command); if none is compatible, with Bun and $OPENGENI_OGTOOL_PACKAGE_SPEC use the exact pinned `bun x -p "$OPENGENI_OGTOOL_PACKAGE_SPEC" ogtool ...`; never guess a version or install `latest`. ' +
  "Default `ogtool list` enumerates every authorized tool with a compact summary, without schemas or an output-size cutoff; `list --json` is structured and `list --full` includes all schemas. Inspect a tool with `ogtool show <tool-path>` and call it with `ogtool call <tool-path> '<json-args>'`. " +
  'When OPENGENI_CODEMODE_CLIENT_MODULE is set, persistent Bun programs must use `const { tools, openGeni } = await import(process.env.OPENGENI_CODEMODE_CLIENT_MODULE!)` (do not import the older image-baked package or invoke /usr/local/bin/ogtool directly); otherwise import them from "@opengeni/codemode"; `ogtool declarations <file.d.ts>` writes catalog types. ' +
  "A call needing review returns `codemode_approval_pending` with an operation ID: keep it and let the review pause the work; never copy the payload into another call to request approval. After approval the worker resumes that exact stored operation with its original action (JavaScript locals do not resume), and `ogtool read <operation-id>` (or `resume` to wait) observes the result from any authorized attempt of the same turn; new calls use the current permission snapshot. Observation failure or outcome_unknown does not prove execution failed; inspect actual state before any separately authorized retry.";
