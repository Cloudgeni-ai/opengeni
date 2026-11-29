#!/usr/bin/env bash
# Bulletin board (prototype) Stop/SessionEnd hook for local agents: Claude Code, Codex, Cursor.
# Posts one record per local session (key l-<tool>-<session_id>) to the board's app webhook.
# The Opengeni recorder then writes the title/summary and overlap flags. Never blocks the agent.
#   Claude Code: .claude/settings.json  {"hooks":{"Stop":[{"hooks":[{"type":"command","command":"/path/stop-hook.sh claude-code"}]}],
#                                         "SessionEnd":[{"hooks":[{"type":"command","command":"/path/stop-hook.sh claude-code done"}]}]}}
#   Codex:       ~/.codex/hooks.json    Stop -> "/path/stop-hook.sh codex"
#   Cursor:      runs Claude Code hooks, or .cursor/hooks.json stop -> "/path/stop-hook.sh cursor"
# Env: OPENGENI_BOARD_URL, OPENGENI_BOARD_SECRET, optional OPENGENI_PERSON.
set -u
tool="${1:-local}"; status="${2:-working}"
[ -n "${OPENGENI_BOARD_URL:-}" ] && [ -n "${OPENGENI_BOARD_SECRET:-}" ] || exit 0
payload="$(cat)"
sid="$(jq -r '.session_id // .conversation_id // empty' <<<"$payload")"; [ -n "$sid" ] || exit 0
cwd="$(jq -r '.cwd // empty' <<<"$payload")"; cwd="${cwd:-$PWD}"
last="$(jq -r '.last_assistant_message // empty' <<<"$payload")"
transcript="$(jq -r '.transcript_path // empty' <<<"$payload")"
if [ -z "$last" ] && [ -f "$transcript" ]; then
  last="$(tail -n 200 "$transcript" | jq -rs '[.[] | select(.type=="assistant") | .message.content[]? | select(.type=="text") | .text] | last // ""' 2>/dev/null)"
fi
# Raw configured remote (not insteadOf-rewritten, so no credential-proxy paths leak), reduced to owner/repo.
repo="$(git -C "$cwd" config --get remote.origin.url 2>/dev/null | sed -E 's#^(git@|ssh://git@|https?://)([^/:]+)[:/]##; s#\.git$##' | awk -F/ 'NF>=2{print $(NF-1)"/"$NF}')"
branch="$(git -C "$cwd" branch --show-current 2>/dev/null)"
person="${OPENGENI_PERSON:-$(git -C "$cwd" config user.name 2>/dev/null)}"
# Files this work touches (uncommitted + committed on the branch), for overlap detection.
files="$( { git -C "$cwd" diff --name-only HEAD; git -C "$cwd" ls-files --others --exclude-standard; \
  git -C "$cwd" diff --name-only "origin/HEAD...HEAD"; } 2>/dev/null | sort -u | head -n 50 | jq -R . | jq -s -c .)"
body="$(jq -n --arg key "l-$tool-$sid" --arg tool "$tool" --arg status "$status" --arg person "$person" \
  --arg repo "$repo" --arg branch "$branch" --arg last "${last:0:2000}" --arg now "$(date -u +%FT%TZ)" \
  --argjson files "${files:-[]}" \
  '{key:$key, kind:"work", where:"local", agent:$tool, status:$status, person:$person, repo:$repo, branch:$branch, files:$files,
    title:(if $branch != "" then $repo + " · " + $branch else $repo end), lastMessage:$last, updatedAt:$now}')"
( curl -fsS -m 10 -X POST "$OPENGENI_BOARD_URL" -H "Authorization: Bearer $OPENGENI_BOARD_SECRET" \
    -H 'Content-Type: application/json' --data "$body" >/dev/null 2>&1 & ) ; exit 0
